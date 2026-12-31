// SPDX-License-Identifier: MIT
pragma solidity 0.8.27;

import {Test, console} from "forge-std/Test.sol";
import {IERC20} from "@openzeppelin/contracts/interfaces/IERC20.sol";
import {IPermit2} from "permit2/src/interfaces/IPermit2.sol";
import {Escrow} from "../../src/Escrow.sol";
import {MockTokenCustomDecimals} from "../mock/MockToken.sol";
import {LocalPermit2} from "../helpers/LocalPermit2.sol";
import {EscrowInvariantsHandler} from "./Escrow.handler.t.sol";

/// @notice Solvency, fee and single-settlement invariants of the escrow across three tokens (18, 8
///         and 6 decimals) with different fee terms, driven by EscrowInvariantsHandler through every
///         deposit, reserve, release, refund and fee path. Real Permit2 is etched at its canonical
///         address (LocalPermit2), so no RPC is needed.
///
///         Runs and depth come from `[invariant]` in foundry.toml; CI raises the runs on every pull
///         request that touches these contracts (the evm-contracts job in .github/workflows/ci.yml).
///
///         Every action is honest apart from `replaySettled`. Witness binding, caller checks, the fee
///         formula and which settler or depositor a batch pays are covered by the unit suites, not here.
contract EscrowInvariantsTest is Test {
    /// @dev `[invariant] depth` in foundry.toml: the vacuity asserts in `afterInvariant` run only
    /// after a sequence of at least this many calls.
    uint256 internal constant INVARIANT_DEPTH = 100;
    uint256 internal constant NUM_TOKENS = 3;

    Escrow public s_escrow;
    EscrowInvariantsHandler public s_handler;
    IERC20[NUM_TOKENS] internal s_tokens;

    function setUp() public {
        IPermit2 permit2 = LocalPermit2.etch();
        uint8[NUM_TOKENS] memory decimals = [uint8(18), uint8(8), uint8(6)];
        for (uint256 t; t < NUM_TOKENS; t++) {
            s_tokens[t] = IERC20(
                address(
                    new MockTokenCustomDecimals(
                        string.concat("Test Token ", vm.toString(t)), string.concat("TEST", vm.toString(t)), decimals[t]
                    )
                )
            );
        }

        s_escrow = new Escrow(permit2, address(this));
        s_handler = new EscrowInvariantsHandler(s_escrow, permit2, s_tokens, decimals);

        s_escrow.grantRole(s_escrow.TOKEN_CONFIG_ROLE(), address(this));
        s_escrow.grantRole(s_escrow.TOKEN_CONFIG_ROLE(), s_handler.tokenAdmin());
        s_escrow.grantRole(s_escrow.TREASURER_ROLE(), s_handler.treasurer());
        // Each token starts on a different fee preset; `setFeeConfig` moves them during the run
        for (uint256 t; t < NUM_TOKENS; t++) {
            (uint88 feePercentage, uint80 minFee, uint80 maxFee) = s_handler.feePreset(t + 1);
            s_escrow.allowTokenAndSetFeeConfig(s_tokens[t], decimals[t], feePercentage, minFee, maxFee);
        }

        bytes4[] memory selectors = new bytes4[](12);
        selectors[0] = EscrowInvariantsHandler.deposit.selector;
        selectors[1] = EscrowInvariantsHandler.depositMany.selector;
        selectors[2] = EscrowInvariantsHandler.directDeposit.selector;
        selectors[3] = EscrowInvariantsHandler.reserve.selector;
        selectors[4] = EscrowInvariantsHandler.release.selector;
        selectors[5] = EscrowInvariantsHandler.releaseMany.selector;
        selectors[6] = EscrowInvariantsHandler.refund.selector;
        selectors[7] = EscrowInvariantsHandler.refundMany.selector;
        selectors[8] = EscrowInvariantsHandler.withdrawFees.selector;
        selectors[9] = EscrowInvariantsHandler.setFeeConfig.selector;
        selectors[10] = EscrowInvariantsHandler.strayTransfer.selector;
        selectors[11] = EscrowInvariantsHandler.replaySettled.selector;
        targetSelector(FuzzSelector({addr: address(s_handler), selectors: selectors}));
        targetContract(address(s_handler));
    }

    /// @dev Visible with -vv: a run in which an action never fired would pass vacuously.
    function afterInvariant() public view {
        console.log("permit2 deposits:", s_handler.s_permit2Deposits());
        console.log("batched deposits:", s_handler.s_batchedDeposits());
        console.log("direct deposits:", s_handler.s_directDeposits());
        console.log("reserves:", s_handler.s_reserves());
        console.log("releases:", s_handler.s_releases());
        console.log("batched releases:", s_handler.s_batchedReleases());
        console.log("refunds:", s_handler.s_refunds());
        console.log("batched refunds:", s_handler.s_batchedRefunds());
        console.log("unreserved refunds:", s_handler.s_unreservedRefunds());
        console.log("fee withdrawals:", s_handler.s_withdrawals());
        console.log("fee config changes:", s_handler.s_feeConfigChanges());
        console.log("stray transfers:", s_handler.s_strays());
        console.log("replay attempts:", s_handler.s_replayAttempts());
        console.log("handler calls:", s_handler.s_calls());
        // Only for a full-depth run: foundry replays a persisted or shrunk failing sequence of a few
        // calls through this hook too, and these asserts would then mask its real reason.
        if (s_handler.s_calls() < INVARIANT_DEPTH) return;
        // Asserted only on what any full-depth run reaches with overwhelming probability: three of
        // the twelve selectors deposit and four settle. A single action (12 selectors, depth 100)
        // is missed by about 1 run in 6,000, which CI reaches within a few pull requests, so the
        // per-action counts are logged above instead of asserted.
        assertGt(
            s_handler.s_permit2Deposits() + s_handler.s_batchedDeposits() + s_handler.s_directDeposits(),
            0,
            "no deposit in this run"
        );
        assertGt(
            s_handler.s_releases() + s_handler.s_batchedReleases() + s_handler.s_refunds()
                + s_handler.s_batchedRefunds() + s_handler.s_unreservedRefunds(),
            0,
            "no settlement in this run"
        );
    }

    /// @notice For every token, the escrow holds at least what it owes, the active
    ///         deposits plus the fee revenue not yet withdrawn.
    function invariant_balanceCoversActiveDepositsPlusFeeRevenue() public view {
        for (uint256 t; t < NUM_TOKENS; t++) {
            IERC20 token = s_tokens[t];
            assertGe(
                token.balanceOf(address(s_escrow)),
                s_handler.activeTotal(token) + s_escrow.getFeeRevenue(token),
                "escrow balance < active deposits + fee revenue"
            );
        }
    }

    /// @notice The exact form: nothing leaks and nothing is created. The balance is the active
    ///         deposits, plus the fee revenue, plus stray transfers no deposit can claim.
    function invariant_balanceEqualsActiveDepositsPlusFeeRevenuePlusStray() public view {
        for (uint256 t; t < NUM_TOKENS; t++) {
            IERC20 token = s_tokens[t];
            assertEq(
                token.balanceOf(address(s_escrow)),
                s_handler.activeTotal(token) + s_escrow.getFeeRevenue(token) + s_handler.ghostStray(address(token)),
                "escrow balance != active deposits + fee revenue + stray transfers"
            );
        }
    }

    /// @notice Fee revenue is exactly the fees of the released deposits less what the treasurer
    ///         withdrew: a refund books no fee, and a fee-config change does not reprice a deposit
    ///         already in flight.
    function invariant_feeRevenueEqualsReleasedFeesLessWithdrawn() public view {
        for (uint256 t; t < NUM_TOKENS; t++) {
            address token = address(s_tokens[t]);
            assertEq(
                s_escrow.getFeeRevenue(IERC20(token)),
                s_handler.ghostFeesAccrued(token) - s_handler.ghostFeesWithdrawn(token),
                "fee revenue != released fees - withdrawn"
            );
        }
    }

    /// @notice Measured payout totals per token: settlers together receive exactly the released
    ///         amounts less the fees the escrow quotes, and depositors together exactly the refunded
    ///         amounts plus the overpayment a direct deposit's reserve returns.
    function invariant_settlementPaysExactlyTheWitnessedAmounts() public view {
        for (uint256 t; t < NUM_TOKENS; t++) {
            address token = address(s_tokens[t]);
            assertEq(
                s_handler.ghostPaidToSettlers(token),
                s_handler.ghostExpectedToSettlers(token),
                "settlers paid != released amounts - fees"
            );
            assertEq(
                s_handler.ghostPaidToDepositors(token),
                s_handler.ghostExpectedToDepositors(token),
                "depositors paid != refunds + reserve overpayments"
            );
        }
    }

    /// @notice Every active deposit has a stored hash and every settled one has none, so the stored
    ///         state is what release and refund check against.
    function invariant_activeDepositsStoredAndSettledDepositsCleared() public view {
        uint256 active = s_handler.activeCount();
        for (uint256 i; i < active; i++) {
            assertNotEq(
                s_escrow.getDepositHash(s_handler.activeDepositId(i)), bytes32(0), "active deposit has no stored hash"
            );
        }
        uint256 settled = s_handler.settledCount();
        for (uint256 i; i < settled; i++) {
            assertEq(s_escrow.getDepositHash(s_handler.settledDepositId(i)), bytes32(0), "settled deposit still stored");
        }
    }

    /// @notice No deposit is released twice or refunded twice, including by a replay of the same
    ///         signed witness (`replaySettled`).
    function invariant_noDepositReleasedOrRefundedTwice() public view {
        assertEq(s_handler.ghostReleasedTwice(), 0, "a deposit was released twice");
        assertEq(s_handler.ghostRefundedTwice(), 0, "a deposit was refunded twice");
    }

    /// @notice No deposit is both released and refunded: once one settles it, the other reverts.
    function invariant_noDepositBothReleasedAndRefunded() public view {
        assertEq(s_handler.ghostReleasedAndRefunded(), 0, "a deposit was both released and refunded");
    }
}
