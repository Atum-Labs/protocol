// SPDX-License-Identifier: MIT
pragma solidity 0.8.27;

import {IERC20} from "@openzeppelin/contracts/interfaces/IERC20.sol";
import {IPermit2} from "permit2/src/interfaces/IPermit2.sol";
import {ISignatureTransfer} from "permit2/src/interfaces/ISignatureTransfer.sol";
import {Escrow} from "../../src/Escrow.sol";
import {IEscrow} from "../../src/interfaces/IEscrow.sol";
import {ITokenConfig} from "../../src/interfaces/ITokenConfig.sol";
import {TestHelpers} from "../helpers/TestHelpers.sol";

/// @notice Handler for the multi-token escrow invariant suite (Escrow.invariants.t.sol).
///
/// It drives the escrow the way production does: Permit2 deposits reserved at deposit time
/// (single and batched), direct deposits that a later `reserve()` charges for a quote, release and
/// refund by the releaser (single and batched), refund of an unreserved direct deposit by its
/// depositor, fee withdrawal by the treasurer, fee-config changes by the token-config role while
/// deposits are in flight, and stray transfers with no deposit behind them. Three tokens with
/// different decimals and fee terms share the escrow's pooled balance, and three depositors spend
/// their own Permit2 and direct-deposit nonces.
///
/// Every input is bounded so that no honest action reverts (foundry.toml sets
/// `fail_on_revert = true`). The one action that expects reverts, `replaySettled`, catches them
/// and counts the calls that did not revert; the invariants require those counts to stay zero.
///
/// Ghost accounting is per token. The payout ghosts are measured: they read the settlers' and
/// depositors' balances around each settlement call instead of trusting the witness.
///
/// Every signature is built BEFORE the `vm.prank` that precedes the escrow call: the signing
/// helpers make cheatcode and console calls, and the prank must land on the escrow call.
contract EscrowInvariantsHandler is TestHelpers {
    enum Status {
        None,
        Active,
        Released,
        Refunded
    }

    /// @dev Everything needed to rebuild a deposit's release or refund witness.
    struct Deposit {
        bytes32 id;
        address depositor;
        address token;
        uint256 amount;
        uint256 feeAmount;
        bytes32 quoteHash;
        address settler;
        bool reserved;
        bool direct;
        Status status;
    }

    uint256 internal constant NUM_TOKENS = 3;
    uint256 internal constant NUM_DEPOSITORS = 3;
    uint256 internal constant NUM_SETTLERS = 2;
    uint256 internal constant MAX_BATCH = 4;
    // Amounts are bounded to [1, MAX_WHOLE_TOKENS] whole tokens. The floor keeps every fee preset
    // below the amount: `determineFee` reverts with FeeExceedsDepositAmount when it is not.
    uint256 internal constant MAX_WHOLE_TOKENS = 1_000_000;

    Escrow public immutable s_escrow;
    IPermit2 public immutable s_permit2;
    IERC20[NUM_TOKENS] internal s_tokens;
    uint8[NUM_TOKENS] internal s_decimals;

    address[NUM_DEPOSITORS] internal s_depositors;
    uint256[NUM_DEPOSITORS] internal s_depositorKeys;
    address[NUM_SETTLERS] internal s_settlers;
    address public reserver;
    uint256 internal s_reserverKey;
    address public releaser;
    uint256 internal s_releaserKey;
    address public treasurer = makeAddr("treasurer");
    address public tokenAdmin = makeAddr("tokenAdmin");
    address public stranger = makeAddr("stranger");
    address public relayer = makeAddr("relayer");

    mapping(address depositor => uint256 nonce) internal s_permitNonce;
    mapping(address depositor => uint256 nonce) internal s_directNonce;

    Deposit[] internal s_deposits;
    // Indices into s_deposits, and each active index's position in s_active plus one
    uint256[] internal s_active;
    mapping(uint256 index => uint256 positionPlusOne) internal s_activePosition;
    uint256[] internal s_settled;

    // Ghosts, per token
    mapping(address token => uint256) public ghostFeesAccrued;
    mapping(address token => uint256) public ghostFeesWithdrawn;
    mapping(address token => uint256) public ghostStray;
    mapping(address token => uint256) public ghostExpectedToSettlers;
    mapping(address token => uint256) public ghostPaidToSettlers;
    mapping(address token => uint256) public ghostExpectedToDepositors;
    mapping(address token => uint256) public ghostPaidToDepositors;

    // Settlement calls on an already settled deposit that did not revert
    uint256 public ghostReleasedTwice;
    uint256 public ghostRefundedTwice;
    uint256 public ghostReleasedAndRefunded;

    // Action counters, so a run in which an action never fired is visible with -vv
    uint256 public s_calls;
    uint256 public s_permit2Deposits;
    uint256 public s_batchedDeposits;
    uint256 public s_directDeposits;
    uint256 public s_reserves;
    uint256 public s_releases;
    uint256 public s_batchedReleases;
    uint256 public s_refunds;
    uint256 public s_batchedRefunds;
    uint256 public s_unreservedRefunds;
    uint256 public s_withdrawals;
    uint256 public s_feeConfigChanges;
    uint256 public s_strays;
    uint256 public s_replayAttempts;

    constructor(Escrow escrow, IPermit2 permit2, IERC20[NUM_TOKENS] memory tokens, uint8[NUM_TOKENS] memory decimals) {
        s_escrow = escrow;
        s_permit2 = permit2;
        s_tokens = tokens;
        s_decimals = decimals;
        (reserver, s_reserverKey) = makeAddrAndKey("reserver");
        (releaser, s_releaserKey) = makeAddrAndKey("releaser");
        for (uint256 i; i < NUM_SETTLERS; i++) {
            s_settlers[i] = makeAddr(string.concat("settler", vm.toString(i)));
        }
        for (uint256 i; i < NUM_DEPOSITORS; i++) {
            (s_depositors[i], s_depositorKeys[i]) = makeAddrAndKey(string.concat("depositor", vm.toString(i)));
            for (uint256 t; t < NUM_TOKENS; t++) {
                vm.prank(s_depositors[i]);
                tokens[t].approve(address(permit2), type(uint256).max);
            }
        }
    }

    ///////////////
    /// ACTIONS ///
    ///////////////

    /// @dev A Permit2 deposit reserved at deposit time, submitted by a relayer. The permit is a
    ///      ceiling at or above the charged source amount, as when the winning quote comes in under
    ///      what the depositor authorized.
    function deposit(uint256 depositorSeed, uint256 tokenSeed, uint256 amount, uint256 headroom, uint256 settlerSeed)
        external
    {
        s_calls++;
        IEscrow.DepositInput memory input = _permit2Deposit(depositorSeed, tokenSeed, amount, headroom, settlerSeed);
        vm.prank(relayer);
        s_escrow.deposit(input);
        s_permit2Deposits++;
    }

    /// @dev One to MAX_BATCH Permit2 deposits in one `depositMany`, mixing depositors and tokens.
    function depositMany(uint256 seed, uint256 count) external {
        s_calls++;
        count = bound(count, 1, MAX_BATCH);
        IEscrow.DepositInput[] memory inputs = new IEscrow.DepositInput[](count);
        for (uint256 i; i < count; i++) {
            uint256 itemSeed = uint256(keccak256(abi.encode(seed, i)));
            inputs[i] = _permit2Deposit(itemSeed, itemSeed >> 8, itemSeed >> 16, itemSeed >> 24, itemSeed >> 32);
        }
        vm.prank(relayer);
        s_escrow.depositMany(inputs);
        s_batchedDeposits += count;
    }

    /// @dev A direct deposit: the depositor approves the exact amount and calls the escrow, as in
    ///      the originator's batch. Stored unreserved, with no fee until `reserve`.
    function directDeposit(uint256 depositorSeed, uint256 tokenSeed, uint256 amount) external {
        s_calls++;
        address depositor = s_depositors[depositorSeed % NUM_DEPOSITORS];
        uint256 t = tokenSeed % NUM_TOKENS;
        IERC20 depositToken = s_tokens[t];
        amount = _boundAmount(t, amount);
        _fund(depositToken, depositor, amount);
        uint256 nonce = s_directNonce[depositor]++;
        IEscrow.DepositWitness memory witness = _depositWitness();
        bytes32 depositId =
            _directDepositId(address(s_escrow), depositor, address(depositToken), nonce, witness, amount);
        // Single pranks: the fuzzer wraps every handler call in a `vm.prank` of its own, which a
        // `vm.startPrank` here cannot override
        vm.prank(depositor);
        depositToken.approve(address(s_escrow), amount);
        vm.prank(depositor);
        s_escrow.directDeposit(
            IEscrow.DirectDepositInput({
                token: address(depositToken), amount: amount, nonce: nonce, depositWitness: witness
            })
        );
        _track(
            Deposit({
                id: depositId,
                depositor: depositor,
                token: address(depositToken),
                amount: amount,
                feeAmount: 0,
                quoteHash: bytes32(0),
                settler: address(0),
                reserved: false,
                direct: true,
                status: Status.Active
            })
        );
        s_directDeposits++;
    }

    /// @dev Reserves an unreserved direct deposit for a quote charging up to its amount, at the
    ///      fee terms fixed when it was funded. The escrow refunds the difference to the depositor.
    function reserve(uint256 seed, uint256 sourceAmount, uint256 settlerSeed) external {
        s_calls++;
        (bool found, uint256 index) = _pickActive(seed, false);
        if (!found) return;
        Deposit storage d = s_deposits[index];
        sourceAmount = bound(sourceAmount, 10 ** s_decimals[_tokenIndex(d.token)], d.amount);
        bytes32 quoteHash = keccak256(abi.encode("quote", index));
        address settler = s_settlers[settlerSeed % NUM_SETTLERS];
        IEscrow.ReserveWitness memory reserveWitness = _constructReserveWitness(d.id, quoteHash, settler, sourceAmount);
        IEscrow.ReserveInput memory input = IEscrow.ReserveInput({
            depositor: d.depositor,
            token: d.token,
            amount: d.amount,
            depositWitness: _depositWitness(),
            reserveWitness: reserveWitness,
            reserveSignature: _constructReserveSignature(s_escrow, reserveWitness, s_reserverKey)
        });
        // Read before the call: a successful reserve consumes the snapshotted terms
        ITokenConfig.TokenConfig memory fundedTerms = s_escrow.getDirectDepositFeeConfig(d.id);
        uint256[NUM_TOKENS] memory depositorsBefore = _depositorBalances();
        vm.prank(relayer);
        s_escrow.reserve(input);
        _recordPaid(depositorsBefore, _depositorBalances(), ghostPaidToDepositors);
        ghostExpectedToDepositors[d.token] += d.amount - sourceAmount;
        d.amount = sourceAmount;
        d.feeAmount = s_escrow.determineFee(sourceAmount, fundedTerms);
        d.quoteHash = quoteHash;
        d.settler = settler;
        d.reserved = true;
        s_reserves++;
    }

    /// @dev Releases one reserved deposit: the settler is paid the amount less the fee, and the fee
    ///      is booked as revenue.
    function release(uint256 seed) external {
        s_calls++;
        (bool found, uint256 index) = _pickActive(seed, true);
        if (!found) return;
        IEscrow.ReleaseInput memory input = _releaseInput(s_deposits[index]);
        uint256[NUM_TOKENS] memory settlersBefore = _settlerBalances();
        vm.prank(relayer);
        s_escrow.release(input);
        _recordPaid(settlersBefore, _settlerBalances(), ghostPaidToSettlers);
        _settleReleased(index);
        s_releases++;
    }

    /// @dev Releases up to MAX_BATCH reserved deposits in one `releaseMany`.
    function releaseMany(uint256 seed, uint256 count) external {
        s_calls++;
        uint256[] memory picked = _pickManyReserved(seed, bound(count, 1, MAX_BATCH));
        if (picked.length == 0) return;
        IEscrow.ReleaseInput[] memory inputs = new IEscrow.ReleaseInput[](picked.length);
        for (uint256 i; i < picked.length; i++) {
            inputs[i] = _releaseInput(s_deposits[picked[i]]);
        }
        uint256[NUM_TOKENS] memory settlersBefore = _settlerBalances();
        vm.prank(relayer);
        s_escrow.releaseMany(inputs);
        _recordPaid(settlersBefore, _settlerBalances(), ghostPaidToSettlers);
        for (uint256 i; i < picked.length; i++) {
            _settleReleased(picked[i]);
        }
        s_batchedReleases += picked.length;
    }

    /// @dev Refunds any active deposit: the releaser refunds a reserved one in full (no fee), the
    ///      depositor refunds an unreserved direct deposit with `refundUnreserved` and no signature.
    function refund(uint256 seed) external {
        s_calls++;
        if (s_active.length == 0) return;
        uint256 index = s_active[seed % s_active.length];
        Deposit memory d = s_deposits[index];
        uint256[NUM_TOKENS] memory depositorsBefore = _depositorBalances();
        if (d.reserved) {
            IEscrow.RefundUnreservedInput memory unreservedInput = _refundUnreservedInput(d);
            vm.prank(d.depositor);
            try s_escrow.refundUnreserved(unreservedInput) {
                ghostReleasedAndRefunded++;
                return;
            } catch {}
            IEscrow.RefundInput memory input = _refundInput(d);
            vm.prank(relayer);
            s_escrow.refund(input);
            s_refunds++;
        } else {
            IEscrow.RefundUnreservedInput memory input = _refundUnreservedInput(d);
            vm.prank(d.depositor);
            s_escrow.refundUnreserved(input);
            s_unreservedRefunds++;
        }
        _recordPaid(depositorsBefore, _depositorBalances(), ghostPaidToDepositors);
        _settleRefunded(index);
    }

    /// @dev Refunds up to MAX_BATCH reserved deposits in one `refundMany`.
    function refundMany(uint256 seed, uint256 count) external {
        s_calls++;
        uint256[] memory picked = _pickManyReserved(seed, bound(count, 1, MAX_BATCH));
        if (picked.length == 0) return;
        IEscrow.RefundInput[] memory inputs = new IEscrow.RefundInput[](picked.length);
        for (uint256 i; i < picked.length; i++) {
            inputs[i] = _refundInput(s_deposits[picked[i]]);
        }
        uint256[NUM_TOKENS] memory depositorsBefore = _depositorBalances();
        vm.prank(relayer);
        s_escrow.refundMany(inputs);
        _recordPaid(depositorsBefore, _depositorBalances(), ghostPaidToDepositors);
        for (uint256 i; i < picked.length; i++) {
            _settleRefunded(picked[i]);
        }
        s_batchedRefunds += picked.length;
    }

    function withdrawFees(uint256 tokenSeed) external {
        s_calls++;
        IERC20 feeToken = s_tokens[tokenSeed % NUM_TOKENS];
        uint256 revenue = s_escrow.getFeeRevenue(feeToken);
        if (revenue == 0) return;
        vm.prank(treasurer);
        s_escrow.withdrawFeeRevenue(feeToken, treasurer);
        ghostFeesWithdrawn[address(feeToken)] += revenue;
        s_withdrawals++;
    }

    /// @dev The token-config role moves a token to another fee preset while deposits are in
    ///      flight. A reserved deposit keeps the fee fixed when it was reserved, and an unreserved
    ///      direct deposit keeps the terms fixed when it was funded, so later settlements must still
    ///      match the witnesses the handler holds.
    function setFeeConfig(uint256 tokenSeed, uint256 presetSeed) external {
        s_calls++;
        IERC20 configToken = s_tokens[tokenSeed % NUM_TOKENS];
        (uint88 feePercentage, uint80 minFee, uint80 maxFee) = feePreset(presetSeed);
        vm.prank(tokenAdmin);
        s_escrow.setTokenFeeConfig(configToken, feePercentage, minFee, maxFee);
        s_feeConfigChanges++;
    }

    /// @dev A transfer with no deposit behind it. No path credits it, so it stays in the balance.
    function strayTransfer(uint256 tokenSeed, uint256 amount) external {
        s_calls++;
        uint256 t = tokenSeed % NUM_TOKENS;
        amount = bound(amount, 1, MAX_WHOLE_TOKENS * 10 ** s_decimals[t]);
        _fund(s_tokens[t], stranger, amount);
        vm.prank(stranger);
        s_tokens[t].transfer(address(s_escrow), amount);
        ghostStray[address(s_tokens[t])] += amount;
        s_strays++;
    }

    /// @dev Tries to settle an already settled deposit again, with correctly signed witnesses: a
    ///      release and a refund for a reserved deposit, the depositor's unreserved refund for an
    ///      unreserved direct deposit. Each must revert; a call that does not is counted, and the
    ///      invariants require the counts to stay zero.
    function replaySettled(uint256 seed) external {
        s_calls++;
        if (s_settled.length == 0) return;
        Deposit memory d = s_deposits[s_settled[seed % s_settled.length]];
        s_replayAttempts++;
        if (d.reserved) {
            IEscrow.ReleaseInput memory releaseInput = _releaseInput(d);
            IEscrow.RefundInput memory refundInput = _refundInput(d);
            try s_escrow.release(releaseInput) {
                if (d.status == Status.Released) ghostReleasedTwice++;
                else ghostReleasedAndRefunded++;
            } catch {}
            try s_escrow.refund(refundInput) {
                if (d.status == Status.Refunded) ghostRefundedTwice++;
                else ghostReleasedAndRefunded++;
            } catch {}
        } else {
            IEscrow.RefundUnreservedInput memory input = _refundUnreservedInput(d);
            vm.prank(d.depositor);
            try s_escrow.refundUnreserved(input) {
                ghostRefundedTwice++;
            } catch {}
        }
    }

    /////////////////////////////
    /// VIEWS FOR THE TEST ///
    /////////////////////////////

    function tokenAt(uint256 t) external view returns (IERC20) {
        return s_tokens[t];
    }

    function activeCount() external view returns (uint256) {
        return s_active.length;
    }

    function settledCount() external view returns (uint256) {
        return s_settled.length;
    }

    function activeDepositId(uint256 position) external view returns (bytes32) {
        return s_deposits[s_active[position]].id;
    }

    function settledDepositId(uint256 position) external view returns (bytes32) {
        return s_deposits[s_settled[position]].id;
    }

    /// @dev Sum of the stored amounts of one token's active deposits, from the per-deposit records.
    function activeTotal(IERC20 tokenToSum) external view returns (uint256 total) {
        for (uint256 i; i < s_active.length; i++) {
            Deposit storage d = s_deposits[s_active[i]];
            if (d.token == address(tokenToSum)) total += d.amount;
        }
    }

    /// @notice The fee presets, in the escrow's 6-decimal units: (percentage, min, max). Each keeps
    ///         the fee below the amount for every amount of at least one whole token, the
    ///         handler's floor.
    function feePreset(uint256 seed) public pure returns (uint88 feePercentage, uint80 minFee, uint80 maxFee) {
        uint256 preset = seed % 4;
        if (preset == 0) return (0, 0, 0); // no fee
        if (preset == 1) return (20_000, 0, 25_000_000); // 0.02%, capped at 25
        if (preset == 2) return (1_000_000, 10_000, 0); // 1%, at least 0.01
        return (50_000, 1_000, 250_000_000); // 0.05%, at least 0.001, capped at 250
    }

    ////////////////
    /// INTERNAL ///
    ////////////////

    function _permit2Deposit(
        uint256 depositorSeed,
        uint256 tokenSeed,
        uint256 amount,
        uint256 headroom,
        uint256 settlerSeed
    ) internal returns (IEscrow.DepositInput memory input) {
        uint256 d = depositorSeed % NUM_DEPOSITORS;
        address depositor = s_depositors[d];
        uint256 t = tokenSeed % NUM_TOKENS;
        address tokenAddress = address(s_tokens[t]);
        amount = _boundAmount(t, amount);
        // The permit authorizes up to twice the charge; only the charge is pulled
        uint256 permitAmount = amount + bound(headroom, 0, amount);
        _fund(s_tokens[t], depositor, amount);
        uint256 nonce = s_permitNonce[depositor]++;
        (ISignatureTransfer.PermitTransferFrom memory permit, IEscrow.DepositWitness memory witness) = _constructDepositPermitWitness(
            tokenAddress, permitAmount, reserver, releaser, nonce, DEFAULT_DEPOSIT_REQUEST_HASH, DEFAULT_DESTINATION
        );
        bytes memory depositSignature =
            _constructDepositSignature(permit, witness, s_permit2, address(s_escrow), s_depositorKeys[d]);
        bytes32 depositId = keccak256(abi.encode(depositor, depositSignature, nonce));
        bytes32 quoteHash = keccak256(abi.encode("quote", s_deposits.length));
        address settler = s_settlers[settlerSeed % NUM_SETTLERS];
        IEscrow.ReserveWitness memory reserveWitness = _constructReserveWitness(depositId, quoteHash, settler, amount);
        input = IEscrow.DepositInput({
            permit: permit,
            depositor: depositor,
            depositWitness: witness,
            depositSignature: depositSignature,
            reserveWitness: reserveWitness,
            reserveSignature: _constructReserveSignature(s_escrow, reserveWitness, s_reserverKey)
        });
        _track(
            Deposit({
                id: depositId,
                depositor: depositor,
                token: tokenAddress,
                amount: amount,
                feeAmount: s_escrow.determineFee(amount, s_escrow.getTokenConfig(IERC20(tokenAddress))),
                quoteHash: quoteHash,
                settler: settler,
                reserved: true,
                direct: false,
                status: Status.Active
            })
        );
    }

    function _releaseInput(Deposit memory d) internal view returns (IEscrow.ReleaseInput memory) {
        IEscrow.ReleaseWitness memory witness = IEscrow.ReleaseWitness({
            depositId: d.id,
            quoteHash: d.quoteHash,
            depositRequestHash: DEFAULT_DEPOSIT_REQUEST_HASH,
            destinationHash: DEFAULT_DESTINATION_HASH,
            depositor: d.depositor,
            token: d.token,
            amount: d.amount,
            feeAmount: d.feeAmount,
            reserver: reserver,
            releaser: releaser,
            settler: d.settler
        });
        return IEscrow.ReleaseInput({
            releaseWitness: witness,
            releaseSignature: _constructReleaseSignature(witness, address(s_escrow), s_releaserKey)
        });
    }

    function _refundInput(Deposit memory d) internal view returns (IEscrow.RefundInput memory) {
        IEscrow.RefundWitness memory witness = IEscrow.RefundWitness({
            depositId: d.id,
            quoteHash: d.quoteHash,
            depositRequestHash: DEFAULT_DEPOSIT_REQUEST_HASH,
            destinationHash: DEFAULT_DESTINATION_HASH,
            depositor: d.depositor,
            token: d.token,
            amount: d.amount,
            feeAmount: d.feeAmount,
            reserver: reserver,
            releaser: releaser,
            settler: d.settler
        });
        return IEscrow.RefundInput({
            refundWitness: witness,
            refundSignature: _constructRefundSignature(witness, address(s_escrow), s_releaserKey)
        });
    }

    function _refundUnreservedInput(Deposit memory d) internal view returns (IEscrow.RefundUnreservedInput memory) {
        return IEscrow.RefundUnreservedInput({
            depositId: d.id,
            depositRequestHash: DEFAULT_DEPOSIT_REQUEST_HASH,
            destinationHash: DEFAULT_DESTINATION_HASH,
            token: d.token,
            amount: d.amount,
            reserver: reserver,
            releaser: releaser
        });
    }

    function _depositWitness() internal view returns (IEscrow.DepositWitness memory) {
        return IEscrow.DepositWitness({
            depositRequestHash: DEFAULT_DEPOSIT_REQUEST_HASH,
            destination: DEFAULT_DESTINATION,
            reserver: reserver,
            releaser: releaser
        });
    }

    function _boundAmount(uint256 t, uint256 amount) internal view returns (uint256) {
        uint256 unit = 10 ** s_decimals[t];
        return bound(amount, unit, MAX_WHOLE_TOKENS * unit);
    }

    function _fund(IERC20 tokenToFund, address account, uint256 amount) internal {
        deal(address(tokenToFund), account, tokenToFund.balanceOf(account) + amount);
    }

    function _tokenIndex(address tokenAddress) internal view returns (uint256) {
        for (uint256 t; t < NUM_TOKENS; t++) {
            if (address(s_tokens[t]) == tokenAddress) return t;
        }
        revert("unknown token");
    }

    function _settlerBalances() internal view returns (uint256[NUM_TOKENS] memory b) {
        for (uint256 t; t < NUM_TOKENS; t++) {
            for (uint256 i; i < NUM_SETTLERS; i++) {
                b[t] += s_tokens[t].balanceOf(s_settlers[i]);
            }
        }
    }

    function _depositorBalances() internal view returns (uint256[NUM_TOKENS] memory b) {
        for (uint256 t; t < NUM_TOKENS; t++) {
            for (uint256 i; i < NUM_DEPOSITORS; i++) {
                b[t] += s_tokens[t].balanceOf(s_depositors[i]);
            }
        }
    }

    /// @dev Adds what a settlement call actually paid, per token, to a measured ghost.
    function _recordPaid(
        uint256[NUM_TOKENS] memory before,
        uint256[NUM_TOKENS] memory afterCall,
        mapping(address => uint256) storage paid
    ) internal {
        for (uint256 t; t < NUM_TOKENS; t++) {
            paid[address(s_tokens[t])] += afterCall[t] - before[t];
        }
    }

    function _track(Deposit memory d) internal {
        s_deposits.push(d);
        uint256 index = s_deposits.length - 1;
        s_active.push(index);
        s_activePosition[index] = s_active.length;
    }

    function _settleReleased(uint256 index) internal {
        Deposit storage d = s_deposits[index];
        ghostExpectedToSettlers[d.token] += d.amount - d.feeAmount;
        ghostFeesAccrued[d.token] += d.feeAmount;
        _untrack(index, Status.Released);
    }

    function _settleRefunded(uint256 index) internal {
        Deposit storage d = s_deposits[index];
        ghostExpectedToDepositors[d.token] += d.amount;
        _untrack(index, Status.Refunded);
    }

    function _untrack(uint256 index, Status status) internal {
        s_deposits[index].status = status;
        uint256 position = s_activePosition[index] - 1;
        uint256 last = s_active[s_active.length - 1];
        s_active[position] = last;
        s_activePosition[last] = position + 1;
        s_active.pop();
        delete s_activePosition[index];
        s_settled.push(index);
    }

    /// @dev Picks an active deposit with the given reserved state, scanning from `seed`.
    function _pickActive(uint256 seed, bool reserved) internal view returns (bool found, uint256 index) {
        uint256 count = s_active.length;
        if (count == 0) return (false, 0);
        uint256 start = seed % count;
        for (uint256 i; i < count; i++) {
            index = s_active[(start + i) % count];
            if (s_deposits[index].reserved == reserved) return (true, index);
        }
        return (false, 0);
    }

    /// @dev Up to `wanted` distinct reserved active deposits, scanning from `seed`.
    function _pickManyReserved(uint256 seed, uint256 wanted) internal view returns (uint256[] memory picked) {
        uint256 count = s_active.length;
        uint256[] memory buffer = new uint256[](wanted);
        uint256 n;
        if (count != 0) {
            uint256 start = seed % count;
            for (uint256 i; i < count && n < wanted; i++) {
                uint256 index = s_active[(start + i) % count];
                if (s_deposits[index].reserved) buffer[n++] = index;
            }
        }
        picked = new uint256[](n);
        for (uint256 i; i < n; i++) {
            picked[i] = buffer[i];
        }
    }
}
