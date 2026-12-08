// SPDX-License-Identifier: MIT
pragma solidity 0.8.27;

import {Test} from "forge-std/Test.sol";
import {IERC20} from "@openzeppelin/contracts/interfaces/IERC20.sol";
import {MockToken} from "./mock/MockToken.sol";
import {Escrow} from "../src/Escrow.sol";
import {IEscrow} from "../src/interfaces/IEscrow.sol";
import {IPermit2} from "permit2/src/interfaces/IPermit2.sol";
import {ISignatureTransfer} from "permit2/src/interfaces/ISignatureTransfer.sol";
import {LocalPermit2} from "./helpers/LocalPermit2.sol";
import {TestHelpers} from "./helpers/TestHelpers.sol";

/// @notice Each (reserver, quoteHash) key remains consumed after release or refund.
contract EscrowOneActiveDepositTest is Test, TestHelpers {
    Escrow internal s_escrow;
    IERC20 internal s_token;
    IPermit2 internal s_permit2;

    address internal depositor;
    uint256 internal depositorPrivateKey;
    address internal reserver;
    uint256 internal reserverPrivateKey;
    address internal otherReserver;
    uint256 internal otherReserverPrivateKey;
    address internal releaser;
    uint256 internal releaserPrivateKey;
    address internal settler = makeAddr("settler");

    uint256 internal constant AMOUNT = 1000e18;
    bytes32 internal constant QUOTE = keccak256("one-active-deposit-quote");
    bytes32 internal constant OTHER_QUOTE = keccak256("one-active-deposit-other-quote");

    function setUp() public {
        s_permit2 = LocalPermit2.etch();
        s_token = IERC20(address(new MockToken("Test Token", "TEST")));
        s_escrow = new Escrow(s_permit2, address(this));
        s_escrow.grantRole(s_escrow.TOKEN_CONFIG_ROLE(), address(this));
        s_escrow.allowToken(s_token, 18);
        s_escrow.setTokenFeeConfig(s_token, 20000, 0, 25000000);

        (depositor, depositorPrivateKey) = makeAddrAndKey("depositor");
        (reserver, reserverPrivateKey) = makeAddrAndKey("reserver");
        (otherReserver, otherReserverPrivateKey) = makeAddrAndKey("otherReserver");
        (releaser, releaserPrivateKey) = makeAddrAndKey("releaser");

        deal(address(s_token), depositor, AMOUNT * 100);
        vm.prank(depositor);
        s_token.approve(address(s_permit2), type(uint256).max);
    }

    // ---- Permit2 deposit() ----

    function _input(uint256 nonce, address _reserver, uint256 _reserverKey, bytes32 quoteHash)
        internal
        view
        returns (IEscrow.DepositInput memory input, bytes32 depositId)
    {
        ISignatureTransfer.PermitTransferFrom memory permit;
        IEscrow.DepositWitness memory witness;
        (permit, witness) = _constructDepositPermitWitness(
            address(s_token), AMOUNT, _reserver, releaser, nonce, DEFAULT_DEPOSIT_REQUEST_HASH, DEFAULT_DESTINATION
        );
        bytes memory depositSignature =
            _constructDepositSignature(permit, witness, s_permit2, address(s_escrow), depositorPrivateKey);
        depositId = expectedDepositId(permit, depositor, witness, depositSignature);
        IEscrow.ReserveWitness memory reserveWitness = _constructReserveWitness(depositId, quoteHash, settler, AMOUNT);
        input = IEscrow.DepositInput({
            permit: permit,
            depositor: depositor,
            depositWitness: witness,
            depositSignature: depositSignature,
            reserveWitness: reserveWitness,
            reserveSignature: _constructReserveSignature(s_escrow, reserveWitness, _reserverKey)
        });
    }

    function _deposit(uint256 nonce, address _reserver, uint256 _reserverKey, bytes32 quoteHash)
        internal
        returns (bytes32 depositId)
    {
        IEscrow.DepositInput memory input;
        (input, depositId) = _input(nonce, _reserver, _reserverKey, quoteHash);
        s_escrow.deposit(input);
    }

    function _fee() internal view returns (uint256) {
        return s_escrow.determineFee(AMOUNT, s_escrow.getTokenConfig(s_token));
    }

    function _releaseWithQuote(bytes32 depositId, address _reserver, bytes32 quoteHash) internal {
        IEscrow.ReleaseWitness memory witness = IEscrow.ReleaseWitness({
            depositId: depositId,
            quoteHash: quoteHash,
            depositRequestHash: DEFAULT_DEPOSIT_REQUEST_HASH,
            destinationHash: DEFAULT_DESTINATION_HASH,
            depositor: depositor,
            token: address(s_token),
            amount: AMOUNT,
            feeAmount: _fee(),
            reserver: _reserver,
            releaser: releaser,
            settler: settler
        });
        releaseDeposit(s_escrow, witness, releaserPrivateKey);
    }

    function _refundWithQuote(bytes32 depositId, address _reserver, bytes32 quoteHash) internal {
        IEscrow.RefundWitness memory witness = IEscrow.RefundWitness({
            depositId: depositId,
            quoteHash: quoteHash,
            depositRequestHash: DEFAULT_DEPOSIT_REQUEST_HASH,
            destinationHash: DEFAULT_DESTINATION_HASH,
            depositor: depositor,
            token: address(s_token),
            amount: AMOUNT,
            feeAmount: _fee(),
            reserver: _reserver,
            releaser: releaser,
            settler: settler
        });
        refundDeposit(s_escrow, witness, releaserPrivateKey);
    }

    // (1) a second active deposit with the same (reserver, quoteHash) reverts
    function test_deposit_secondActiveDepositWithSameReserverAndQuote_reverts() public {
        bytes32 firstId = _deposit(1, reserver, reserverPrivateKey, QUOTE);

        (IEscrow.DepositInput memory second,) = _input(2, reserver, reserverPrivateKey, QUOTE);
        vm.expectRevert(abi.encodeWithSelector(IEscrow.QuoteHashAlreadyActive.selector, reserver, QUOTE, firstId));
        s_escrow.deposit(second);
    }

    function test_depositMany_secondActiveDepositWithSameReserverAndQuote_revertsTheBatch() public {
        IEscrow.DepositInput[] memory inputs = new IEscrow.DepositInput[](2);
        (IEscrow.DepositInput memory first, bytes32 firstId) = _input(1, reserver, reserverPrivateKey, QUOTE);
        inputs[0] = first;
        (inputs[1],) = _input(2, reserver, reserverPrivateKey, QUOTE);
        vm.expectRevert(abi.encodeWithSelector(IEscrow.QuoteHashAlreadyActive.selector, reserver, QUOTE, firstId));
        s_escrow.depositMany(inputs);
    }

    // (2) the same key stays consumed after release
    function test_deposit_sameKeyRejectedAfterRelease() public {
        bytes32 firstId = _deposit(1, reserver, reserverPrivateKey, QUOTE);
        _releaseWithQuote(firstId, reserver, QUOTE);

        (IEscrow.DepositInput memory second,) = _input(2, reserver, reserverPrivateKey, QUOTE);
        vm.expectRevert(abi.encodeWithSelector(IEscrow.QuoteHashAlreadyActive.selector, reserver, QUOTE, firstId));
        s_escrow.deposit(second);
    }

    // (3) the same key stays consumed after refund
    function test_deposit_sameKeyRejectedAfterRefund() public {
        bytes32 firstId = _deposit(1, reserver, reserverPrivateKey, QUOTE);
        _refundWithQuote(firstId, reserver, QUOTE);

        (IEscrow.DepositInput memory second,) = _input(2, reserver, reserverPrivateKey, QUOTE);
        vm.expectRevert(abi.encodeWithSelector(IEscrow.QuoteHashAlreadyActive.selector, reserver, QUOTE, firstId));
        s_escrow.deposit(second);
    }

    // (4) another reserver, or another quote hash, is unaffected while the first is active
    function test_deposit_differentReserverSameQuote_isUnaffected() public {
        _deposit(1, reserver, reserverPrivateKey, QUOTE);
        bytes32 secondId = _deposit(2, otherReserver, otherReserverPrivateKey, QUOTE);
        assertTrue(s_escrow.getDepositHash(secondId) != bytes32(0));
    }

    function test_deposit_sameReserverDifferentQuote_isUnaffected() public {
        _deposit(1, reserver, reserverPrivateKey, QUOTE);
        bytes32 secondId = _deposit(2, reserver, reserverPrivateKey, OTHER_QUOTE);
        assertTrue(s_escrow.getDepositHash(secondId) != bytes32(0));
    }

    // Releasing one deposit preserves the other deposit's quote key
    function test_release_doesNotClearAnotherDepositsKey() public {
        bytes32 firstId = _deposit(1, reserver, reserverPrivateKey, QUOTE);
        bytes32 secondId = _deposit(2, otherReserver, otherReserverPrivateKey, QUOTE);
        _releaseWithQuote(firstId, reserver, QUOTE);

        (IEscrow.DepositInput memory third,) = _input(3, otherReserver, otherReserverPrivateKey, QUOTE);
        vm.expectRevert(abi.encodeWithSelector(IEscrow.QuoteHashAlreadyActive.selector, otherReserver, QUOTE, secondId));
        s_escrow.deposit(third);
    }

    // ---- direct deposit + reserve() ----

    function _direct(uint256 nonce, address _reserver)
        internal
        returns (IEscrow.DirectDepositInput memory input, bytes32 id)
    {
        IEscrow.DepositWitness memory witness = IEscrow.DepositWitness({
            depositRequestHash: DEFAULT_DEPOSIT_REQUEST_HASH,
            destination: DEFAULT_DESTINATION,
            reserver: _reserver,
            releaser: releaser
        });
        id = _directDepositId(address(s_escrow), depositor, address(s_token), nonce, witness, AMOUNT);
        input = IEscrow.DirectDepositInput({
            token: address(s_token), amount: AMOUNT, nonce: nonce, depositWitness: witness
        });
        vm.startPrank(depositor);
        s_token.approve(address(s_escrow), AMOUNT);
        s_escrow.directDeposit(input);
        vm.stopPrank();
    }

    function _reserve(IEscrow.DirectDepositInput memory input, bytes32 id, uint256 reserverKey, bytes32 quoteHash)
        internal
    {
        IEscrow.ReserveWitness memory reserveWitness = _constructReserveWitness(id, quoteHash, settler, AMOUNT);
        s_escrow.reserve(
            IEscrow.ReserveInput({
                depositor: depositor,
                token: input.token,
                amount: input.amount,
                depositWitness: input.depositWitness,
                reserveWitness: reserveWitness,
                reserveSignature: _constructReserveSignature(s_escrow, reserveWitness, reserverKey)
            })
        );
    }

    // reserve() takes the key too: a direct deposit cannot be reserved under a quote an active
    // deposit of the same reserver already holds
    function test_reserve_quoteHeldByAnActiveDeposit_reverts() public {
        bytes32 firstId = _deposit(1, reserver, reserverPrivateKey, QUOTE);
        (IEscrow.DirectDepositInput memory input, bytes32 id) = _direct(7, reserver);

        IEscrow.ReserveWitness memory reserveWitness = _constructReserveWitness(id, QUOTE, settler, AMOUNT);
        IEscrow.ReserveInput memory reserveInput = IEscrow.ReserveInput({
            depositor: depositor,
            token: input.token,
            amount: input.amount,
            depositWitness: input.depositWitness,
            reserveWitness: reserveWitness,
            reserveSignature: _constructReserveSignature(s_escrow, reserveWitness, reserverPrivateKey)
        });
        vm.expectRevert(abi.encodeWithSelector(IEscrow.QuoteHashAlreadyActive.selector, reserver, QUOTE, firstId));
        s_escrow.reserve(reserveInput);
    }

    // reserve() consumes the key while the reserved direct deposit is still open
    function test_deposit_quoteConsumedByAnOpenReservedDirectDeposit_reverts() public {
        (IEscrow.DirectDepositInput memory input, bytes32 idA) = _direct(7, reserver);
        _reserve(input, idA, reserverPrivateKey, QUOTE);

        (IEscrow.DepositInput memory second,) = _input(1, reserver, reserverPrivateKey, QUOTE);
        vm.expectRevert(abi.encodeWithSelector(IEscrow.QuoteHashAlreadyActive.selector, reserver, QUOTE, idA));
        s_escrow.deposit(second);
    }

    // Replaying a released deposit hits its own consumed key, and the error names that deposit
    function test_deposit_replayOfAReleasedDeposit_revertsNamingItsOwnId() public {
        (IEscrow.DepositInput memory input, bytes32 firstId) = _input(1, reserver, reserverPrivateKey, QUOTE);
        s_escrow.deposit(input);
        _releaseWithQuote(firstId, reserver, QUOTE);

        vm.expectRevert(abi.encodeWithSelector(IEscrow.QuoteHashAlreadyActive.selector, reserver, QUOTE, firstId));
        s_escrow.deposit(input);
    }

    // An unreserved direct deposit holds no key, and one that is refunded unreserved frees nothing
    function test_directDeposit_unreservedHoldsNoKey_andReserveStaysConsumedAfterRefund() public {
        (IEscrow.DirectDepositInput memory a, bytes32 idA) = _direct(7, reserver);
        _direct(8, reserver); // second unreserved deposit, same reserver: no key taken, no revert
        _reserve(a, idA, reserverPrivateKey, QUOTE);

        _refundWithQuote(idA, reserver, QUOTE);
        (IEscrow.DepositInput memory second,) = _input(1, reserver, reserverPrivateKey, QUOTE);
        vm.expectRevert(abi.encodeWithSelector(IEscrow.QuoteHashAlreadyActive.selector, reserver, QUOTE, idA));
        s_escrow.deposit(second);
    }
}
