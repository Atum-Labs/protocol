// SPDX-License-Identifier: MIT
pragma solidity 0.8.27;

import {Test, Vm} from "forge-std/Test.sol";
import {IERC20} from "@openzeppelin/contracts/interfaces/IERC20.sol";
import {IERC20Errors} from "@openzeppelin/contracts/interfaces/draft-IERC6093.sol";
import {Pausable} from "@openzeppelin/contracts/utils/Pausable.sol";
import {IPermit2} from "permit2/src/interfaces/IPermit2.sol";
import {MockToken, SkimmingToken} from "./mock/MockToken.sol";
import {Escrow} from "../src/Escrow.sol";
import {IEscrow} from "../src/interfaces/IEscrow.sol";
import {ITokenConfig} from "../src/interfaces/ITokenConfig.sol";
import {LocalPermit2} from "./helpers/LocalPermit2.sol";
import {TestHelpers} from "./helpers/TestHelpers.sol";
import {FeeSnapshotCallbackToken} from "./Escrow.directDeposit.t.sol";

/// @notice CORE-5876: `directDepositAndReserve`, the originator-executed direct deposit and its
///         reservation in one call. It must behave exactly as `directDeposit` followed by `reserve`
///         from the same account (same storage, same logs, same transfers), and any revert in
///         either half must leave nothing behind: no stored deposit, no fee snapshot, no spent
///         nonce, no consumed quote key and no moved tokens.
contract EscrowDirectDepositAndReserveTest is Test, TestHelpers {
    Escrow public s_escrow;
    IERC20 public s_token;
    IPermit2 public s_permit2;

    address public owner;
    uint256 public ownerPrivateKey;
    address public reserver;
    uint256 public reserverPrivateKey;
    address public releaser;
    uint256 public releaserPrivateKey;
    address public settler = makeAddr("settler");

    uint256 public constant DEPOSIT_AMOUNT = 1000e18;
    uint256 public constant DEFAULT_NONCE = 1;
    uint256 public s_feeAmount;

    // Storage slots of the escrow's private mappings, as `forge inspect Escrow storageLayout`
    // reports them. `test_storageSlots_positiveControl` pins them against a successful call, so a
    // layout change fails there rather than making the "nothing consumed" checks below vacuous.
    uint256 internal constant ACTIVE_DEPOSIT_HASHES_SLOT = 9;
    uint256 internal constant CONSUMED_QUOTE_DEPOSITS_SLOT = 10;
    uint256 internal constant DIRECT_NONCE_BITMAP_SLOT = 11;

    function setUp() public {
        s_permit2 = LocalPermit2.etch();
        MockToken mockToken = new MockToken("Test Token", "TEST");
        s_token = IERC20(address(mockToken));

        s_escrow = new Escrow(s_permit2, address(this));
        s_escrow.grantRole(s_escrow.TOKEN_CONFIG_ROLE(), address(this));
        s_escrow.grantRole(s_escrow.PAUSER_ROLE(), address(this));
        s_escrow.allowToken(s_token, 18);
        s_escrow.setTokenFeeConfig(s_token, 20000, 0, 25000000);
        s_feeAmount = s_escrow.determineFee(DEPOSIT_AMOUNT, s_escrow.getTokenConfig(s_token));

        (owner, ownerPrivateKey) = makeAddrAndKey("owner");
        (reserver, reserverPrivateKey) = makeAddrAndKey("reserver");
        (releaser, releaserPrivateKey) = makeAddrAndKey("releaser");

        deal(address(s_token), owner, DEPOSIT_AMOUNT * 1000);
    }

    // ------------------------------------------------------------------------------------------
    // Fixture helpers
    // ------------------------------------------------------------------------------------------

    function _witness() internal view returns (IEscrow.DepositWitness memory) {
        return IEscrow.DepositWitness({
            depositRequestHash: DEFAULT_DEPOSIT_REQUEST_HASH,
            destination: DEFAULT_DESTINATION,
            reserver: reserver,
            releaser: releaser
        });
    }

    function _deposit(uint256 amount, uint256 nonce) internal view returns (IEscrow.DirectDepositInput memory) {
        return
            IEscrow.DirectDepositInput({
                token: address(s_token), amount: amount, nonce: nonce, depositWitness: _witness()
            });
    }

    function _idOf(IEscrow.DirectDepositInput memory deposit) internal view returns (bytes32) {
        return _directDepositId(
            address(s_escrow), owner, deposit.token, deposit.nonce, deposit.depositWitness, deposit.amount
        );
    }

    /// @dev A valid atomic input for `deposit`, reserved by `reserver` for `sourceAmount` under the
    ///      per-deposit default quote hash.
    function _atomic(IEscrow.DirectDepositInput memory deposit, uint256 sourceAmount)
        internal
        view
        returns (IEscrow.DirectDepositAndReserveInput memory input, bytes32 depositId)
    {
        depositId = _idOf(deposit);
        input = _atomicFor(deposit, depositId, _quoteHashFor(depositId), settler, sourceAmount, reserverPrivateKey);
    }

    function _atomicFor(
        IEscrow.DirectDepositInput memory deposit,
        bytes32 witnessDepositId,
        bytes32 quoteHash,
        address settlerOrZero,
        uint256 sourceAmount,
        uint256 signerKey
    ) internal view returns (IEscrow.DirectDepositAndReserveInput memory) {
        IEscrow.ReserveWitness memory reserveWitness =
            _constructReserveWitness(witnessDepositId, quoteHash, settlerOrZero, sourceAmount);
        return IEscrow.DirectDepositAndReserveInput({
            deposit: deposit,
            reserveWitness: reserveWitness,
            reserveSignature: _constructReserveSignature(s_escrow, reserveWitness, signerKey)
        });
    }

    /// @dev The `ReserveInput` a separate `reserve()` for the same deposit carries.
    function _reserveInputOf(IEscrow.DirectDepositAndReserveInput memory input)
        internal
        view
        returns (IEscrow.ReserveInput memory)
    {
        return IEscrow.ReserveInput({
            depositor: owner,
            token: input.deposit.token,
            amount: input.deposit.amount,
            depositWitness: input.deposit.depositWitness,
            reserveWitness: input.reserveWitness,
            reserveSignature: input.reserveSignature
        });
    }

    function _approve(uint256 amount) internal {
        vm.prank(owner);
        s_token.approve(address(s_escrow), amount);
    }

    function _call(IEscrow.DirectDepositAndReserveInput memory input) internal returns (bytes32) {
        vm.prank(owner);
        return s_escrow.directDepositAndReserve(input);
    }

    function _reservedHash(bytes32 depositId, uint256 sourceAmount, uint256 feeAmount) internal view returns (bytes32) {
        return keccak256(
            abi.encode(
                IEscrow.ActiveDeposit({
                    depositor: owner,
                    quoteHash: _quoteHashFor(depositId),
                    depositRequestHash: DEFAULT_DEPOSIT_REQUEST_HASH,
                    destinationHash: DEFAULT_DESTINATION_HASH,
                    token: address(s_token),
                    amount: sourceAmount,
                    feeAmount: feeAmount,
                    reserver: reserver,
                    releaser: releaser,
                    settler: settler
                })
            )
        );
    }

    function _fee(uint256 amount) internal view returns (uint256) {
        return s_escrow.determineFee(amount, s_escrow.getTokenConfig(s_token));
    }

    // ---- raw storage reads, for what the escrow exposes no getter for ----

    function _quoteHolder(address quoteReserver, bytes32 quoteHash) internal view returns (bytes32) {
        bytes32 key = keccak256(abi.encode(quoteReserver, quoteHash));
        return vm.load(address(s_escrow), keccak256(abi.encode(key, CONSUMED_QUOTE_DEPOSITS_SLOT)));
    }

    function _nonceUsed(address account, uint256 nonce) internal view returns (bool) {
        bytes32 inner = keccak256(abi.encode(account, DIRECT_NONCE_BITMAP_SLOT));
        uint256 word = uint256(vm.load(address(s_escrow), keccak256(abi.encode(nonce >> 8, inner))));
        return (word >> (nonce & 0xff)) & 1 == 1;
    }

    /// @dev Calls with `input` expecting `revertData` (a selector only when `selectorOnly`) and
    ///      asserts the call left nothing: no stored hash or fee snapshot under the id the deposit
    ///      derives, nonce unspent, quote key unclaimed, balances unchanged.
    function _assertRevertsLeavingNothing(
        IEscrow.DirectDepositAndReserveInput memory input,
        bytes memory revertData,
        bool selectorOnly
    ) internal {
        bytes32 depositId = _idOf(input.deposit);
        address token = input.deposit.token;
        uint256 ownerBefore = IERC20(token).balanceOf(owner);
        uint256 escrowBefore = IERC20(token).balanceOf(address(s_escrow));
        bytes32 quoteHolderBefore = _quoteHolder(input.deposit.depositWitness.reserver, input.reserveWitness.quoteHash);

        if (selectorOnly) vm.expectPartialRevert(bytes4(revertData));
        else vm.expectRevert(revertData);
        vm.prank(owner);
        s_escrow.directDepositAndReserve(input);

        assertEq(s_escrow.getDepositHash(depositId), bytes32(0), "no deposit is left behind");
        assertEq(s_escrow.getDirectDepositFeeConfig(depositId).tokenDecimals, 0, "no fee snapshot is left behind");
        assertFalse(_nonceUsed(owner, input.deposit.nonce), "the nonce is not spent");
        assertEq(
            _quoteHolder(input.deposit.depositWitness.reserver, input.reserveWitness.quoteHash),
            quoteHolderBefore,
            "the quote key is not claimed"
        );
        assertEq(IERC20(token).balanceOf(owner), ownerBefore, "the depositor's balance is unchanged");
        assertEq(IERC20(token).balanceOf(address(s_escrow)), escrowBefore, "the escrow's balance is unchanged");
    }

    // ------------------------------------------------------------------------------------------
    // Happy path
    // ------------------------------------------------------------------------------------------

    // One call funds and reserves the deposit: the logs of both halves, in order, the reserved tuple
    // stored, the fee snapshot consumed, the nonce spent and the quote key claimed.
    function test_directDepositAndReserve_happyPath() public {
        (IEscrow.DirectDepositAndReserveInput memory input, bytes32 depositId) =
            _atomic(_deposit(DEPOSIT_AMOUNT, DEFAULT_NONCE), DEPOSIT_AMOUNT);
        _approve(DEPOSIT_AMOUNT);
        uint256 ownerBefore = s_token.balanceOf(owner);

        vm.expectEmit(true, true, true, true, address(s_token));
        emit IERC20.Transfer(owner, address(s_escrow), DEPOSIT_AMOUNT);
        vm.expectEmit(true, true, true, true, address(s_escrow));
        emit IEscrow.Deposited(
            depositId, bytes32(0), owner, address(0), address(s_token), DEPOSIT_AMOUNT, 0, reserver, releaser
        );
        vm.expectEmit(true, true, true, true, address(s_escrow));
        emit IEscrow.DepositCommitments(depositId, DEFAULT_DEPOSIT_REQUEST_HASH, DEFAULT_DESTINATION_HASH);
        vm.expectEmit(true, true, true, true, address(s_escrow));
        emit IEscrow.DepositReserved(depositId, _quoteHashFor(depositId), settler, DEPOSIT_AMOUNT, s_feeAmount);

        assertEq(_call(input), depositId, "returns the derived id");
        vm.snapshotGasLastCall("direct_deposit_and_reserve_success");

        assertEq(s_escrow.getDepositHash(depositId), _reservedHash(depositId, DEPOSIT_AMOUNT, s_feeAmount));
        assertEq(s_escrow.getDirectDepositFeeConfig(depositId).tokenDecimals, 0, "fee snapshot consumed");
        assertTrue(_nonceUsed(owner, DEFAULT_NONCE), "nonce spent");
        assertEq(_quoteHolder(reserver, _quoteHashFor(depositId)), depositId, "quote key claimed");
        assertEq(ownerBefore - s_token.balanceOf(owner), DEPOSIT_AMOUNT);
        assertEq(s_token.balanceOf(address(s_escrow)), DEPOSIT_AMOUNT);
    }

    // A quote below the deposited maximum: the full amount is pulled and the difference sent back
    // in the same call, as `reserve()` does.
    function test_directDepositAndReserve_partialQuoteRefundsTheRest() public {
        uint256 sourceAmount = DEPOSIT_AMOUNT / 2;
        uint256 feeAmount = _fee(sourceAmount);
        (IEscrow.DirectDepositAndReserveInput memory input, bytes32 depositId) =
            _atomic(_deposit(DEPOSIT_AMOUNT, DEFAULT_NONCE), sourceAmount);
        _approve(DEPOSIT_AMOUNT);
        uint256 ownerBefore = s_token.balanceOf(owner);

        vm.expectEmit(true, true, true, true, address(s_escrow));
        emit IEscrow.DepositReserved(depositId, _quoteHashFor(depositId), settler, sourceAmount, feeAmount);
        vm.expectEmit(true, true, true, true, address(s_token));
        emit IERC20.Transfer(address(s_escrow), owner, DEPOSIT_AMOUNT - sourceAmount);
        _call(input);
        vm.snapshotGasLastCall("direct_deposit_and_reserve_partial_success");

        assertEq(s_escrow.getDepositHash(depositId), _reservedHash(depositId, sourceAmount, feeAmount));
        assertEq(ownerBefore - s_token.balanceOf(owner), sourceAmount, "only the charge leaves the depositor");
        assertEq(s_token.balanceOf(address(s_escrow)), sourceAmount, "the escrow holds the charge");
    }

    // The slot constants above are right: after a successful call they read the claimed quote key
    // and the spent nonce bit, so the "nothing consumed" checks on revert are not vacuous.
    function test_storageSlots_positiveControl() public {
        (IEscrow.DirectDepositAndReserveInput memory input, bytes32 depositId) =
            _atomic(_deposit(DEPOSIT_AMOUNT, 300), DEPOSIT_AMOUNT);
        assertFalse(_nonceUsed(owner, 300));
        assertEq(_quoteHolder(reserver, _quoteHashFor(depositId)), bytes32(0));
        _approve(DEPOSIT_AMOUNT);
        _call(input);
        assertTrue(_nonceUsed(owner, 300));
        assertFalse(_nonceUsed(owner, 301));
        assertEq(_quoteHolder(reserver, _quoteHashFor(depositId)), depositId);
        assertEq(
            vm.load(address(s_escrow), keccak256(abi.encode(depositId, ACTIVE_DEPOSIT_HASHES_SLOT))),
            s_escrow.getDepositHash(depositId)
        );
    }

    // ------------------------------------------------------------------------------------------
    // Equivalence with the two-step path
    // ------------------------------------------------------------------------------------------

    struct Outcome {
        bytes32 depositHash;
        uint8 snapshotDecimals;
        bool nonceUsed;
        bytes32 quoteHolder;
        uint256 ownerBalance;
        uint256 escrowBalance;
        uint256 feeRevenue;
    }

    function _outcome(bytes32 depositId, uint256 nonce, bytes32 quoteHash) internal view returns (Outcome memory) {
        return Outcome({
            depositHash: s_escrow.getDepositHash(depositId),
            snapshotDecimals: s_escrow.getDirectDepositFeeConfig(depositId).tokenDecimals,
            nonceUsed: _nonceUsed(owner, nonce),
            quoteHolder: _quoteHolder(reserver, quoteHash),
            ownerBalance: s_token.balanceOf(owner),
            escrowBalance: s_token.balanceOf(address(s_escrow)),
            feeRevenue: s_escrow.getFeeRevenue(s_token)
        });
    }

    /// @dev Runs `directDeposit` then `reserve` (both from the owner) and, from the same starting
    ///      state, `directDepositAndReserve`, and requires identical storage, balances and logs,
    ///      log for log: emitter, topics and data, in order.
    function _assertEquivalent(uint256 amount, uint256 sourceAmount, uint256 nonce) internal {
        (IEscrow.DirectDepositAndReserveInput memory input, bytes32 depositId) =
            _atomic(_deposit(amount, nonce), sourceAmount);
        bytes32 quoteHash = input.reserveWitness.quoteHash;
        _approve(amount);
        uint256 start = vm.snapshotState();

        vm.recordLogs();
        vm.prank(owner);
        bytes32 twoStepId = s_escrow.directDeposit(input.deposit);
        vm.prank(owner);
        s_escrow.reserve(_reserveInputOf(input));
        Vm.Log[] memory twoStepLogs = vm.getRecordedLogs();
        Outcome memory twoStep = _outcome(depositId, nonce, quoteHash);

        vm.revertToState(start);

        vm.recordLogs();
        bytes32 atomicId = _call(input);
        Vm.Log[] memory atomicLogs = vm.getRecordedLogs();
        Outcome memory atomic = _outcome(depositId, nonce, quoteHash);

        assertEq(atomicId, twoStepId, "same id");
        assertEq(atomicId, depositId, "the id the spec derives");
        assertEq(keccak256(abi.encode(atomic)), keccak256(abi.encode(twoStep)), "same storage and balances");
        assertEq(atomic.depositHash, _reservedHash(depositId, sourceAmount, _fee(sourceAmount)), "reserved tuple");
        assertEq(atomicLogs.length, twoStepLogs.length, "same number of logs");
        for (uint256 i; i < atomicLogs.length; i++) {
            assertEq(atomicLogs[i].emitter, twoStepLogs[i].emitter, "same emitter");
            assertEq(atomicLogs[i].topics, twoStepLogs[i].topics, "same topics");
            assertEq(atomicLogs[i].data, twoStepLogs[i].data, "same data");
        }
    }

    function test_equivalence_fullCharge() public {
        _assertEquivalent(DEPOSIT_AMOUNT, DEPOSIT_AMOUNT, DEFAULT_NONCE);
    }

    function test_equivalence_partialCharge() public {
        _assertEquivalent(DEPOSIT_AMOUNT, DEPOSIT_AMOUNT / 3, DEFAULT_NONCE);
    }

    function testFuzz_equivalence(uint256 amount, uint256 sourceAmount, uint256 nonce) public {
        amount = bound(amount, 1e6, DEPOSIT_AMOUNT * 1000);
        sourceAmount = bound(sourceAmount, 1e6, amount);
        _assertEquivalent(amount, sourceAmount, nonce);
    }

    // ------------------------------------------------------------------------------------------
    // The deposit-first flow is unchanged, and an atomic deposit settles like any reserved one
    // ------------------------------------------------------------------------------------------

    function test_twoStepFlowStillWorksAlongside() public {
        // An atomic deposit, then a separate direct deposit and reserve with the next nonce
        (IEscrow.DirectDepositAndReserveInput memory first, bytes32 firstId) =
            _atomic(_deposit(DEPOSIT_AMOUNT, DEFAULT_NONCE), DEPOSIT_AMOUNT);
        _approve(DEPOSIT_AMOUNT);
        _call(first);

        (IEscrow.DirectDepositAndReserveInput memory second, bytes32 secondId) =
            _atomic(_deposit(DEPOSIT_AMOUNT, DEFAULT_NONCE + 1), DEPOSIT_AMOUNT);
        _approve(DEPOSIT_AMOUNT);
        vm.prank(owner);
        assertEq(s_escrow.directDeposit(second.deposit), secondId);
        s_escrow.reserve(_reserveInputOf(second));

        assertEq(s_escrow.getDepositHash(firstId), _reservedHash(firstId, DEPOSIT_AMOUNT, s_feeAmount));
        assertEq(s_escrow.getDepositHash(secondId), _reservedHash(secondId, DEPOSIT_AMOUNT, s_feeAmount));
    }

    function test_releaseAfterAtomicPaysTheSettler() public {
        uint256 sourceAmount = DEPOSIT_AMOUNT / 2;
        uint256 feeAmount = _fee(sourceAmount);
        (IEscrow.DirectDepositAndReserveInput memory input, bytes32 depositId) =
            _atomic(_deposit(DEPOSIT_AMOUNT, DEFAULT_NONCE), sourceAmount);
        _approve(DEPOSIT_AMOUNT);
        _call(input);

        releaseDeposit(
            s_escrow,
            depositId,
            owner,
            address(s_token),
            sourceAmount,
            feeAmount,
            reserver,
            releaser,
            settler,
            releaserPrivateKey
        );
        assertEq(s_escrow.getDepositHash(depositId), bytes32(0));
        assertEq(s_token.balanceOf(settler), sourceAmount - feeAmount);
        assertEq(s_escrow.getFeeRevenue(s_token), feeAmount);
    }

    function test_refundAfterAtomicReturnsTheCharge() public {
        uint256 sourceAmount = DEPOSIT_AMOUNT / 2;
        (IEscrow.DirectDepositAndReserveInput memory input, bytes32 depositId) =
            _atomic(_deposit(DEPOSIT_AMOUNT, DEFAULT_NONCE), sourceAmount);
        _approve(DEPOSIT_AMOUNT);
        uint256 ownerBefore = s_token.balanceOf(owner);
        _call(input);

        refundDeposit(
            s_escrow,
            depositId,
            owner,
            address(s_token),
            sourceAmount,
            _fee(sourceAmount),
            reserver,
            releaser,
            settler,
            releaserPrivateKey
        );
        assertEq(s_escrow.getDepositHash(depositId), bytes32(0));
        assertEq(s_token.balanceOf(owner), ownerBefore, "the depositor is whole");
    }

    // The deposit is reserved, so the depositor's signature-free refund no longer applies, nor a
    // second reserve.
    function test_atomicDepositIsNotUnreserved() public {
        (IEscrow.DirectDepositAndReserveInput memory input, bytes32 depositId) =
            _atomic(_deposit(DEPOSIT_AMOUNT, DEFAULT_NONCE), DEPOSIT_AMOUNT);
        _approve(DEPOSIT_AMOUNT);
        _call(input);

        vm.prank(owner);
        vm.expectPartialRevert(IEscrow.InvalidWitnessValues.selector);
        s_escrow.refundUnreserved(
            IEscrow.RefundUnreservedInput({
                depositId: depositId,
                depositRequestHash: DEFAULT_DEPOSIT_REQUEST_HASH,
                destinationHash: DEFAULT_DESTINATION_HASH,
                token: address(s_token),
                amount: DEPOSIT_AMOUNT,
                reserver: reserver,
                releaser: releaser
            })
        );

        vm.expectPartialRevert(IEscrow.InvalidWitnessValues.selector);
        s_escrow.reserve(_reserveInputOf(input));
    }

    // Replaying the same call fails on the spent nonce, before any transfer.
    function test_replayRevertsOnTheNonce() public {
        (IEscrow.DirectDepositAndReserveInput memory input,) =
            _atomic(_deposit(DEPOSIT_AMOUNT, DEFAULT_NONCE), DEPOSIT_AMOUNT);
        _approve(2 * DEPOSIT_AMOUNT);
        _call(input);

        vm.prank(owner);
        vm.expectRevert(abi.encodeWithSelector(IEscrow.NonceAlreadyUsed.selector, DEFAULT_NONCE));
        s_escrow.directDepositAndReserve(input);
    }

    // ------------------------------------------------------------------------------------------
    // Deposit half: every revert of `directDeposit`, and nothing is left
    // ------------------------------------------------------------------------------------------

    function _validInput() internal view returns (IEscrow.DirectDepositAndReserveInput memory input) {
        (input,) = _atomic(_deposit(DEPOSIT_AMOUNT, DEFAULT_NONCE), DEPOSIT_AMOUNT);
    }

    /// @dev Re-signs the reserve witness for the id `input.deposit` now derives, so a test that
    ///      alters the deposit half reaches the deposit half's own check.
    function _resign(IEscrow.DirectDepositAndReserveInput memory input)
        internal
        view
        returns (IEscrow.DirectDepositAndReserveInput memory)
    {
        bytes32 depositId = _idOf(input.deposit);
        return _atomicFor(
            input.deposit,
            depositId,
            _quoteHashFor(depositId),
            settler,
            input.reserveWitness.sourceAmount,
            reserverPrivateKey
        );
    }

    function test_revert_whenPaused() public {
        _approve(DEPOSIT_AMOUNT);
        s_escrow.pause();
        _assertRevertsLeavingNothing(_validInput(), abi.encodeWithSelector(Pausable.EnforcedPause.selector), false);
    }

    function test_revert_tokenNotAllowed() public {
        _approve(DEPOSIT_AMOUNT);
        s_escrow.disallowToken(s_token);
        _assertRevertsLeavingNothing(
            _validInput(), abi.encodeWithSelector(ITokenConfig.TokenNotAllowed.selector, s_token), false
        );
    }

    function test_revert_zeroReserver() public {
        IEscrow.DirectDepositAndReserveInput memory input = _validInput();
        input.deposit.depositWitness.reserver = address(0);
        _approve(DEPOSIT_AMOUNT);
        _assertRevertsLeavingNothing(
            _resign(input), abi.encodeWithSelector(IEscrow.ReserverCannotBeZeroAddress.selector), false
        );
    }

    function test_revert_zeroReleaser() public {
        IEscrow.DirectDepositAndReserveInput memory input = _validInput();
        input.deposit.depositWitness.releaser = address(0);
        _approve(DEPOSIT_AMOUNT);
        _assertRevertsLeavingNothing(
            _resign(input), abi.encodeWithSelector(IEscrow.ReleaserCannotBeZeroAddress.selector), false
        );
    }

    function test_revert_zeroDepositRequestHash() public {
        IEscrow.DirectDepositAndReserveInput memory input = _validInput();
        input.deposit.depositWitness.depositRequestHash = bytes32(0);
        _approve(DEPOSIT_AMOUNT);
        _assertRevertsLeavingNothing(
            _resign(input), abi.encodeWithSelector(IEscrow.DepositRequestHashCannotBeEmpty.selector), false
        );
    }

    function test_revert_emptyDestination() public {
        IEscrow.DirectDepositAndReserveInput memory input = _validInput();
        input.deposit.depositWitness.destination = "";
        _approve(DEPOSIT_AMOUNT);
        _assertRevertsLeavingNothing(
            _resign(input), abi.encodeWithSelector(IEscrow.DestinationCannotBeEmpty.selector), false
        );
    }

    function test_revert_destinationTooLong() public {
        IEscrow.DirectDepositAndReserveInput memory input = _validInput();
        input.deposit.depositWitness.destination = string(new bytes(257));
        _approve(DEPOSIT_AMOUNT);
        _assertRevertsLeavingNothing(
            _resign(input), abi.encodeWithSelector(IEscrow.DestinationTooLong.selector, 257), false
        );
    }

    function test_revert_zeroAmount() public {
        IEscrow.DirectDepositAndReserveInput memory input = _validInput();
        input.deposit.amount = 0;
        input.reserveWitness.sourceAmount = 0;
        _assertRevertsLeavingNothing(
            _resign(input), abi.encodeWithSelector(IEscrow.DepositAmountCannotBeZero.selector), false
        );
    }

    function test_revert_nonceAlreadyUsedByDirectDeposit() public {
        IEscrow.DirectDepositAndReserveInput memory input = _validInput();
        _approve(2 * DEPOSIT_AMOUNT);
        vm.prank(owner);
        bytes32 earlierId = s_escrow.directDeposit(input.deposit);
        bytes32 earlierHash = s_escrow.getDepositHash(earlierId);

        vm.prank(owner);
        vm.expectRevert(abi.encodeWithSelector(IEscrow.NonceAlreadyUsed.selector, DEFAULT_NONCE));
        s_escrow.directDepositAndReserve(input);
        assertEq(s_escrow.getDepositHash(earlierId), earlierHash, "the earlier deposit is untouched");
    }

    function test_revert_withoutApproval() public {
        _assertRevertsLeavingNothing(
            _validInput(),
            abi.encodeWithSelector(
                IERC20Errors.ERC20InsufficientAllowance.selector, address(s_escrow), 0, DEPOSIT_AMOUNT
            ),
            false
        );
    }

    // A fee-on-transfer token delivers short and the exact-transfer check refuses it.
    function test_revert_nonExactTransfer() public {
        SkimmingToken skimming = new SkimmingToken("Skim", "SKM", 100);
        skimming.mint(owner, DEPOSIT_AMOUNT);
        s_escrow.allowToken(IERC20(address(skimming)), 18);
        IEscrow.DirectDepositAndReserveInput memory input = _validInput();
        input.deposit.token = address(skimming);
        vm.prank(owner);
        skimming.approve(address(s_escrow), DEPOSIT_AMOUNT);
        uint256 skim = DEPOSIT_AMOUNT / 100;
        _assertRevertsLeavingNothing(
            _resign(input),
            abi.encodeWithSelector(IEscrow.NonExactTransfer.selector, DEPOSIT_AMOUNT, DEPOSIT_AMOUNT - skim),
            false
        );
    }

    // ------------------------------------------------------------------------------------------
    // Reserve half: every revert `reserve()` can reach here undoes the deposit half
    // ------------------------------------------------------------------------------------------

    function test_revert_reserveWitnessNamesAnotherId() public {
        IEscrow.DirectDepositInput memory deposit = _deposit(DEPOSIT_AMOUNT, DEFAULT_NONCE);
        bytes32 depositId = _idOf(deposit);
        bytes32 otherId = keccak256("some other id");
        IEscrow.DirectDepositAndReserveInput memory input =
            _atomicFor(deposit, otherId, _quoteHashFor(otherId), settler, DEPOSIT_AMOUNT, reserverPrivateKey);
        _approve(DEPOSIT_AMOUNT);
        _assertRevertsLeavingNothing(
            input, abi.encodeWithSelector(IEscrow.ReserveDepositIdMismatch.selector, depositId, otherId), false
        );
    }

    // The case the id check exists for: the owner already holds an unreserved deposit with the same
    // tuple under another nonce, and the reserver signed for that one. Reserving it from here would
    // leave the new deposit unreserved; the call must refuse instead.
    function test_revert_cannotReserveAnOlderIdenticalDeposit() public {
        IEscrow.DirectDepositInput memory older = _deposit(DEPOSIT_AMOUNT, DEFAULT_NONCE);
        bytes32 olderId = _idOf(older);
        _approve(DEPOSIT_AMOUNT);
        vm.prank(owner);
        s_escrow.directDeposit(older);
        bytes32 olderHash = s_escrow.getDepositHash(olderId);

        IEscrow.DirectDepositInput memory newer = _deposit(DEPOSIT_AMOUNT, DEFAULT_NONCE + 1);
        bytes32 newerId = _idOf(newer);
        IEscrow.DirectDepositAndReserveInput memory input =
            _atomicFor(newer, olderId, _quoteHashFor(olderId), settler, DEPOSIT_AMOUNT, reserverPrivateKey);
        _approve(DEPOSIT_AMOUNT);
        _assertRevertsLeavingNothing(
            input, abi.encodeWithSelector(IEscrow.ReserveDepositIdMismatch.selector, newerId, olderId), false
        );
        assertEq(s_escrow.getDepositHash(olderId), olderHash, "the older deposit is still unreserved");
    }

    function testFuzz_revert_anyOtherWitnessIdMismatches(bytes32 otherId) public {
        IEscrow.DirectDepositInput memory deposit = _deposit(DEPOSIT_AMOUNT, DEFAULT_NONCE);
        bytes32 depositId = _idOf(deposit);
        vm.assume(otherId != depositId);
        IEscrow.DirectDepositAndReserveInput memory input =
            _atomicFor(deposit, otherId, _quoteHashFor(otherId), settler, DEPOSIT_AMOUNT, reserverPrivateKey);
        _approve(DEPOSIT_AMOUNT);
        _assertRevertsLeavingNothing(
            input, abi.encodeWithSelector(IEscrow.ReserveDepositIdMismatch.selector, depositId, otherId), false
        );
    }

    function test_revert_zeroSettler() public {
        IEscrow.DirectDepositInput memory deposit = _deposit(DEPOSIT_AMOUNT, DEFAULT_NONCE);
        bytes32 depositId = _idOf(deposit);
        _approve(DEPOSIT_AMOUNT);
        _assertRevertsLeavingNothing(
            _atomicFor(deposit, depositId, _quoteHashFor(depositId), address(0), DEPOSIT_AMOUNT, reserverPrivateKey),
            abi.encodeWithSelector(IEscrow.SettlerCannotBeZeroAddress.selector),
            false
        );
    }

    function test_revert_zeroQuoteHash() public {
        IEscrow.DirectDepositInput memory deposit = _deposit(DEPOSIT_AMOUNT, DEFAULT_NONCE);
        bytes32 depositId = _idOf(deposit);
        _approve(DEPOSIT_AMOUNT);
        _assertRevertsLeavingNothing(
            _atomicFor(deposit, depositId, bytes32(0), settler, DEPOSIT_AMOUNT, reserverPrivateKey),
            abi.encodeWithSelector(IEscrow.QuoteHashCannotBeEmpty.selector),
            false
        );
    }

    function test_revert_zeroSourceAmount() public {
        _approve(DEPOSIT_AMOUNT);
        (IEscrow.DirectDepositAndReserveInput memory input,) = _atomic(_deposit(DEPOSIT_AMOUNT, DEFAULT_NONCE), 0);
        _assertRevertsLeavingNothing(input, abi.encodeWithSelector(IEscrow.InvalidSourceAmount.selector), false);
    }

    function test_revert_sourceAmountAboveAmount() public {
        _approve(DEPOSIT_AMOUNT);
        (IEscrow.DirectDepositAndReserveInput memory input,) =
            _atomic(_deposit(DEPOSIT_AMOUNT, DEFAULT_NONCE), DEPOSIT_AMOUNT + 1);
        _assertRevertsLeavingNothing(input, abi.encodeWithSelector(IEscrow.InvalidSourceAmount.selector), false);
    }

    function test_revert_signatureByAnotherKey() public {
        (, uint256 strangerKey) = makeAddrAndKey("stranger");
        IEscrow.DirectDepositInput memory deposit = _deposit(DEPOSIT_AMOUNT, DEFAULT_NONCE);
        bytes32 depositId = _idOf(deposit);
        _approve(DEPOSIT_AMOUNT);
        _assertRevertsLeavingNothing(
            _atomicFor(deposit, depositId, _quoteHashFor(depositId), settler, DEPOSIT_AMOUNT, strangerKey),
            abi.encodeWithSelector(IEscrow.InvalidSignature.selector),
            false
        );
    }

    // The signature must cover the witness as submitted: a settler swapped after signing fails.
    function test_revert_signatureOverAnotherSettler() public {
        IEscrow.DirectDepositAndReserveInput memory input = _validInput();
        input.reserveWitness.settler = makeAddr("other settler");
        _approve(DEPOSIT_AMOUNT);
        _assertRevertsLeavingNothing(input, abi.encodeWithSelector(IEscrow.InvalidSignature.selector), false);
    }

    function test_revert_chargeAtOrBelowTheFeeFloor() public {
        s_escrow.setTokenFeeConfig(s_token, 20000, 1_000_000, 25000000);
        _approve(DEPOSIT_AMOUNT);
        (IEscrow.DirectDepositAndReserveInput memory input,) = _atomic(_deposit(DEPOSIT_AMOUNT, DEFAULT_NONCE), 1e18);
        _assertRevertsLeavingNothing(
            input, abi.encodeWithSelector(ITokenConfig.FeeExceedsDepositAmount.selector, 1e18, 1e18), false
        );
    }

    // CORE-3245: a quote key an earlier deposit consumed cannot be claimed again, and the new
    // deposit is not left behind unreserved.
    function test_revert_quoteHashAlreadyConsumed() public {
        bytes32 sharedQuote = keccak256("shared quote");
        IEscrow.DirectDepositInput memory first = _deposit(DEPOSIT_AMOUNT, DEFAULT_NONCE);
        bytes32 firstId = _idOf(first);
        _approve(DEPOSIT_AMOUNT);
        _call(_atomicFor(first, firstId, sharedQuote, settler, DEPOSIT_AMOUNT, reserverPrivateKey));
        assertEq(_quoteHolder(reserver, sharedQuote), firstId);

        IEscrow.DirectDepositInput memory second = _deposit(DEPOSIT_AMOUNT, DEFAULT_NONCE + 1);
        bytes32 secondId = _idOf(second);
        _approve(DEPOSIT_AMOUNT);
        _assertRevertsLeavingNothing(
            _atomicFor(second, secondId, sharedQuote, settler, DEPOSIT_AMOUNT, reserverPrivateKey),
            abi.encodeWithSelector(IEscrow.QuoteHashAlreadyActive.selector, reserver, sharedQuote, firstId),
            false
        );
        assertEq(_quoteHolder(reserver, sharedQuote), firstId, "the first deposit still holds the key");
    }

    // The library the escrow delegates the reserve half to is gone: the call reverts with empty data
    // (the escrow's extcodesize guard) and the deposit half, which ran first, is undone with it.
    function test_revert_missingLibraryUndoesTheDeposit() public {
        address lib = _linkedLibrary(address(s_escrow).code);
        vm.etch(lib, "");
        _approve(DEPOSIT_AMOUNT);
        _assertRevertsLeavingNothing(_validInput(), bytes(""), false);
    }

    /// @dev The reserve library's address, read from the escrow's runtime code (as in
    ///      Escrow.directDeposit.t.sol): the one PUSH20 whose code has the library's length.
    function _linkedLibrary(bytes memory escrowCode) internal view returns (address lib) {
        uint256 libraryLength = vm.getDeployedCode("EscrowReserveLib.sol:EscrowReserveLib").length;
        for (uint256 i = 0; i + 21 <= escrowCode.length; i++) {
            if (escrowCode[i] != 0x73) continue;
            address candidate;
            assembly {
                candidate := shr(96, mload(add(add(escrowCode, 0x21), i)))
            }
            if (candidate.code.length != libraryLength) continue;
            assertTrue(lib == address(0) || lib == candidate, "the escrow embeds more than one library");
            lib = candidate;
        }
        assertTrue(lib != address(0), "the escrow does not embed a linked library address");
    }

    // ------------------------------------------------------------------------------------------
    // Reentrancy: the token gets control twice, at the pull and at the surplus refund
    // ------------------------------------------------------------------------------------------

    /// @dev Swaps in the callback token; the token itself is the depositor, so a nested call it
    ///      makes has the depositor's `msg.sender`.
    function _useCallbackToken() internal returns (FeeSnapshotCallbackToken token) {
        token = new FeeSnapshotCallbackToken();
        s_token = IERC20(address(token));
        s_escrow.allowToken(s_token, 18);
        s_escrow.setTokenFeeConfig(s_token, 20000, 0, 25000000);
        owner = address(token);
        deal(address(token), owner, DEPOSIT_AMOUNT * 1000);
    }

    // At the pull the deposit is already stored unreserved. A nested `reserve()` of it succeeds,
    // so the outer reserve half then finds a reserved tuple and the whole call reverts.
    function test_reentrancy_reserveDuringPullRevertsTheWholeCall() public {
        FeeSnapshotCallbackToken token = _useCallbackToken();
        (IEscrow.DirectDepositAndReserveInput memory input, bytes32 depositId) =
            _atomic(_deposit(DEPOSIT_AMOUNT, DEFAULT_NONCE), DEPOSIT_AMOUNT);
        token.configurePull(
            s_escrow,
            depositId,
            abi.encodeCall(s_escrow.reserve, (_reserveInputOf(input))),
            FeeSnapshotCallbackToken.PullPhase.BeforeFundsLand
        );
        _approve(DEPOSIT_AMOUNT);
        _assertRevertsLeavingNothing(input, abi.encodeWithSelector(IEscrow.InvalidWitnessValues.selector), true);
    }

    // A nested `refundUnreserved()` after the funds land takes them back out: the exact-transfer
    // check refuses the pull and the whole call reverts.
    function test_reentrancy_refundUnreservedDuringPullRevertsTheWholeCall() public {
        FeeSnapshotCallbackToken token = _useCallbackToken();
        (IEscrow.DirectDepositAndReserveInput memory input, bytes32 depositId) =
            _atomic(_deposit(DEPOSIT_AMOUNT, DEFAULT_NONCE), DEPOSIT_AMOUNT);
        token.configurePull(
            s_escrow,
            depositId,
            abi.encodeCall(
                s_escrow.refundUnreserved,
                (IEscrow.RefundUnreservedInput({
                        depositId: depositId,
                        depositRequestHash: DEFAULT_DEPOSIT_REQUEST_HASH,
                        destinationHash: DEFAULT_DESTINATION_HASH,
                        token: address(s_token),
                        amount: DEPOSIT_AMOUNT,
                        reserver: reserver,
                        releaser: releaser
                    }))
            ),
            FeeSnapshotCallbackToken.PullPhase.AfterFundsLand
        );
        _approve(DEPOSIT_AMOUNT);
        _assertRevertsLeavingNothing(
            input, abi.encodeWithSelector(IEscrow.NonExactTransfer.selector, DEPOSIT_AMOUNT, 0), false
        );
    }

    /// @dev Runs a partial-charge atomic call whose surplus refund hands the token control, which
    ///      makes `reentry`. The nested call must fail with `expected` and the outer call succeed
    ///      with the deposit reserved exactly once.
    function _assertSurplusRefundReentryFails(bytes memory reentry, bytes4 expected) internal {
        FeeSnapshotCallbackToken token = FeeSnapshotCallbackToken(address(s_token));
        uint256 sourceAmount = DEPOSIT_AMOUNT / 2;
        (IEscrow.DirectDepositAndReserveInput memory input, bytes32 depositId) =
            _atomic(_deposit(DEPOSIT_AMOUNT, DEFAULT_NONCE), sourceAmount);
        if (reentry.length == 0) {
            reentry = abi.encodeCall(s_escrow.directDepositAndReserve, (input));
        }
        token.configure(s_escrow, depositId, reentry, false);
        _approve(2 * DEPOSIT_AMOUNT);
        uint256 ownerBefore = token.balanceOf(owner);

        assertEq(_call(input), depositId);

        assertTrue(token.attempted(), "the surplus refund handed the token control");
        assertFalse(token.reentrySucceeded(), "the nested call failed");
        assertEq(bytes4(token.reentryResult()), expected, "for the expected reason");
        assertEq(s_escrow.getDepositHash(depositId), _reservedHash(depositId, sourceAmount, _fee(sourceAmount)));
        assertEq(ownerBefore - token.balanceOf(owner), sourceAmount);
        assertEq(token.balanceOf(address(s_escrow)), sourceAmount);
    }

    function test_reentrancy_reserveDuringSurplusRefundFails() public {
        _useCallbackToken();
        (IEscrow.DirectDepositAndReserveInput memory input,) =
            _atomic(_deposit(DEPOSIT_AMOUNT, DEFAULT_NONCE), DEPOSIT_AMOUNT / 2);
        _assertSurplusRefundReentryFails(
            abi.encodeCall(s_escrow.reserve, (_reserveInputOf(input))), IEscrow.InvalidWitnessValues.selector
        );
    }

    function test_reentrancy_sameCallDuringSurplusRefundFailsOnTheNonce() public {
        _useCallbackToken();
        _assertSurplusRefundReentryFails("", IEscrow.NonceAlreadyUsed.selector);
    }

    // The surplus refund is the last step; when it fails the reservation and the deposit both undo.
    function test_revert_failedSurplusRefundUndoesEverything() public {
        FeeSnapshotCallbackToken token = _useCallbackToken();
        (IEscrow.DirectDepositAndReserveInput memory input, bytes32 depositId) =
            _atomic(_deposit(DEPOSIT_AMOUNT, DEFAULT_NONCE), DEPOSIT_AMOUNT / 2);
        token.configure(s_escrow, depositId, "", true);
        _approve(DEPOSIT_AMOUNT);
        _assertRevertsLeavingNothing(input, bytes("outbound blocked"), false);
    }
}
