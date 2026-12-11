// SPDX-License-Identifier: MIT
pragma solidity 0.8.27;

import {Test, Vm} from "forge-std/Test.sol";
import {FulfillmentProxy} from "../src/FulfillmentProxy.sol";
import {IFulfillmentProxy} from "../src/interfaces/IFulfillmentProxy.sol";
import {MockToken} from "./mock/MockToken.sol";
import {ReceivePolicyToken, RECEIVE_POLICY_GUARD} from "./mock/ReceivePolicyToken.sol";
import {IERC20} from "@openzeppelin/contracts/interfaces/IERC20.sol";

/**
 * @title FulfillmentProxyReceivePolicyTest
 * @notice On a token where a blocked transfer is diverted to a guard address instead of reverting,
 * a successful transferFrom does not mean the recipient was paid. The proxy must refuse to report a
 * fulfillment that the guard absorbed, and must keep reporting the ones that were delivered.
 */
contract FulfillmentProxyReceivePolicyTest is Test {
    address public constant GUARD = RECEIVE_POLICY_GUARD;
    uint256 public constant AMOUNT = 1000;
    bytes32 public constant DEFAULT_QUOTE_HASH = keccak256("quoteHash");

    FulfillmentProxy public s_fp;
    ReceivePolicyToken public s_tempo;
    ReceivePolicyToken public s_tempoB;
    MockToken public s_plain;

    address public s_settler;
    address public s_recipient;

    function setUp() public {
        s_fp = new FulfillmentProxy(address(this));
        s_tempo = new ReceivePolicyToken("TempoToken", "TMP");
        s_tempoB = new ReceivePolicyToken("TempoTokenB", "TMPB");
        s_plain = new MockToken("MockToken", "MTK");

        s_settler = makeAddr("settler");
        s_recipient = makeAddr("recipient");

        s_tempo.mint(s_settler, 1_000_000);
        s_tempoB.mint(s_settler, 1_000_000);
        s_plain.mint(s_settler, 1_000_000);

        vm.startPrank(s_settler);
        s_tempo.approve(address(s_fp), type(uint256).max);
        s_tempoB.approve(address(s_fp), type(uint256).max);
        s_plain.approve(address(s_fp), type(uint256).max);
        vm.stopPrank();
    }

    // HELPERS

    function _f(bytes32 quoteHash, address to, address token, uint256 amount)
        internal
        pure
        returns (IFulfillmentProxy.Fulfillment memory)
    {
        return IFulfillmentProxy.Fulfillment({quoteHash: quoteHash, to: to, token: token, amount: amount});
    }

    function _payoutHeld(address token, address to, uint256 amount) internal pure returns (bytes memory) {
        return abi.encodeWithSelector(IFulfillmentProxy.PayoutHeld.selector, token, to, amount);
    }

    /// @dev On chain a reverted call's logs are discarded, so no reverted fulfillment can leave a
    /// Fulfilled behind. Foundry's vm.recordLogs, however, keeps logs a reverted call emitted, so this
    /// pins that the proxy emits Fulfilled/FulfilledMany only after the delivery check has passed:
    /// moving the emit above the delivery makes the blocked-recipient tests fail here.
    function _assertNoFulfilledEvents(Vm.Log[] memory logs) internal view {
        for (uint256 i = 0; i < logs.length; i++) {
            if (logs[i].emitter != address(s_fp) || logs[i].topics.length == 0) {
                continue;
            }
            assertTrue(logs[i].topics[0] != IFulfillmentProxy.Fulfilled.selector, "Fulfilled emitted");
            assertTrue(logs[i].topics[0] != IFulfillmentProxy.FulfilledMany.selector, "FulfilledMany emitted");
        }
    }

    // MOCK FIDELITY
    // The revert tests below are only meaningful if the mock really diverts without reverting. These
    // pin that, so a mock that silently behaved like a plain ERC-20 cannot make them pass vacuously.

    function test_receivePolicyToken_blockedTransferFrom_succeedsAndCreditsGuard() public {
        s_tempo.setReceivePolicy(s_recipient, s_settler, true);
        vm.prank(s_settler);
        s_tempo.approve(address(this), AMOUNT);
        uint256 settlerBefore = s_tempo.balanceOf(s_settler);

        vm.expectEmit(true, true, true, true, address(s_tempo));
        emit IERC20.Transfer(s_settler, GUARD, AMOUNT);
        vm.expectEmit(true, true, true, true, address(s_tempo));
        emit ReceivePolicyToken.TransferBlocked(s_settler, s_recipient, AMOUNT);
        bool ok = s_tempo.transferFrom(s_settler, s_recipient, AMOUNT);

        assertTrue(ok);
        assertEq(s_tempo.balanceOf(s_settler), settlerBefore - AMOUNT);
        assertEq(s_tempo.allowance(s_settler, address(this)), 0);
        assertEq(s_tempo.balanceOf(s_recipient), 0);
        assertEq(s_tempo.balanceOf(GUARD), AMOUNT);
    }

    function test_receivePolicyToken_virtualAddress_creditsMasterAndReportsZero() public {
        address virtualAddr = makeAddr("virtual");
        address master = makeAddr("master");
        s_tempo.registerVirtualAddress(virtualAddr, master);

        vm.prank(s_settler);
        assertTrue(s_tempo.transfer(virtualAddr, AMOUNT));

        assertEq(s_tempo.balanceOf(master), AMOUNT);
        assertEq(s_tempo.balanceOf(virtualAddr), 0);
        assertEq(s_tempo.balanceOf(GUARD), 0);
    }

    function test_receivePolicyToken_virtualAddress_blockedMaster_creditsGuard() public {
        address virtualAddr = makeAddr("virtual");
        address master = makeAddr("master");
        s_tempo.registerVirtualAddress(virtualAddr, master);
        s_tempo.setReceivePolicy(master, s_settler, true);

        vm.prank(s_settler);
        assertTrue(s_tempo.transfer(virtualAddr, AMOUNT));

        assertEq(s_tempo.balanceOf(master), 0);
        assertEq(s_tempo.balanceOf(GUARD), AMOUNT);
    }

    // BLOCKED RECIPIENT: fulfill

    function test_fulfill_blockedRecipient_revertsPayoutHeld() public {
        s_tempo.setReceivePolicy(s_recipient, s_settler, true);
        uint256 settlerBefore = s_tempo.balanceOf(s_settler);

        vm.recordLogs();
        vm.expectRevert(_payoutHeld(address(s_tempo), s_recipient, AMOUNT));
        vm.prank(s_settler);
        s_fp.fulfill(_f(DEFAULT_QUOTE_HASH, s_recipient, address(s_tempo), AMOUNT));

        _assertNoFulfilledEvents(vm.getRecordedLogs());
        assertEq(s_tempo.balanceOf(s_settler), settlerBefore);
        assertEq(s_tempo.balanceOf(s_recipient), 0);
        assertEq(s_tempo.balanceOf(GUARD), 0);
    }

    /// @dev Tempo refuses a transfer addressed to the guard outright rather than crediting it, so on
    /// the Tempo token the payout fails inside the token, before the proxy's own check is reached.
    function test_fulfill_toGuardOnDivertingToken_revertsAddressReserved() public {
        uint256 settlerBefore = s_tempo.balanceOf(s_settler);

        vm.recordLogs();
        vm.expectRevert(ReceivePolicyToken.AddressReserved.selector);
        vm.prank(s_settler);
        s_fp.fulfill(_f(DEFAULT_QUOTE_HASH, GUARD, address(s_tempo), AMOUNT));

        _assertNoFulfilledEvents(vm.getRecordedLogs());
        assertEq(s_tempo.balanceOf(s_settler), settlerBefore);
        assertEq(s_tempo.balanceOf(GUARD), 0);
    }

    // BLOCKED RECIPIENT: strictFulfill

    /// @dev The second half pins that the reverted call did not burn the quoteHash: once the policy
    /// stops blocking, the very same strict fulfillment goes through.
    function test_strictFulfill_blockedRecipient_revertsPayoutHeldAndLeavesQuoteHashUnspent() public {
        s_tempo.setReceivePolicy(s_recipient, s_settler, true);
        uint256 settlerBefore = s_tempo.balanceOf(s_settler);
        IFulfillmentProxy.Fulfillment memory params = _f(DEFAULT_QUOTE_HASH, s_recipient, address(s_tempo), AMOUNT);

        vm.recordLogs();
        vm.expectRevert(_payoutHeld(address(s_tempo), s_recipient, AMOUNT));
        vm.prank(s_settler);
        s_fp.strictFulfill(params, block.timestamp + 1000);

        _assertNoFulfilledEvents(vm.getRecordedLogs());
        assertEq(s_tempo.balanceOf(s_settler), settlerBefore);
        assertEq(s_tempo.balanceOf(s_recipient), 0);
        assertEq(s_tempo.balanceOf(GUARD), 0);

        s_tempo.setReceivePolicy(s_recipient, s_settler, false);

        vm.expectEmit(true, true, true, true, address(s_fp));
        emit IFulfillmentProxy.Fulfilled(
            params.quoteHash, s_settler, params.to, params.token, params.amount, block.timestamp
        );
        vm.prank(s_settler);
        s_fp.strictFulfill(params, block.timestamp + 1000);

        assertEq(s_tempo.balanceOf(s_recipient), AMOUNT);
        assertEq(s_tempo.balanceOf(s_settler), settlerBefore - AMOUNT);
        assertEq(s_tempo.balanceOf(GUARD), 0);
    }

    // BLOCKED RECIPIENT: fulfillMany

    /// @dev Last position is the case a check hoisted out of the loop, or run only on the first
    /// item, would miss.
    function test_fulfillMany_lastItemBlocked_revertsPayoutHeldAndDeliversNothing() public {
        address r0 = makeAddr("r0");
        address r1 = makeAddr("r1");
        address r2 = makeAddr("r2");
        s_tempo.setReceivePolicy(r2, s_settler, true);

        IFulfillmentProxy.Fulfillment[] memory params = new IFulfillmentProxy.Fulfillment[](3);
        params[0] = _f(keccak256("q0"), r0, address(s_tempo), 100);
        params[1] = _f(keccak256("q1"), r1, address(s_tempo), 200);
        params[2] = _f(keccak256("q2"), r2, address(s_tempo), 300);
        uint256 settlerBefore = s_tempo.balanceOf(s_settler);

        vm.recordLogs();
        vm.expectRevert(_payoutHeld(address(s_tempo), r2, 300));
        vm.prank(s_settler);
        s_fp.fulfillMany(params);

        _assertNoFulfilledEvents(vm.getRecordedLogs());
        assertEq(s_tempo.balanceOf(s_settler), settlerBefore);
        assertEq(s_tempo.balanceOf(r0), 0);
        assertEq(s_tempo.balanceOf(r1), 0);
        assertEq(s_tempo.balanceOf(r2), 0);
        assertEq(s_tempo.balanceOf(GUARD), 0);
    }

    function test_fulfillMany_firstItemBlocked_revertsPayoutHeldAndDeliversNothing() public {
        address r0 = makeAddr("r0");
        address r1 = makeAddr("r1");
        address r2 = makeAddr("r2");
        s_tempo.setReceivePolicy(r0, s_settler, true);

        IFulfillmentProxy.Fulfillment[] memory params = new IFulfillmentProxy.Fulfillment[](3);
        params[0] = _f(keccak256("q0"), r0, address(s_tempo), 100);
        params[1] = _f(keccak256("q1"), r1, address(s_tempo), 200);
        params[2] = _f(keccak256("q2"), r2, address(s_tempo), 300);
        uint256 settlerBefore = s_tempo.balanceOf(s_settler);

        vm.recordLogs();
        vm.expectRevert(_payoutHeld(address(s_tempo), r0, 100));
        vm.prank(s_settler);
        s_fp.fulfillMany(params);

        _assertNoFulfilledEvents(vm.getRecordedLogs());
        assertEq(s_tempo.balanceOf(s_settler), settlerBefore);
        assertEq(s_tempo.balanceOf(r0), 0);
        assertEq(s_tempo.balanceOf(r1), 0);
        assertEq(s_tempo.balanceOf(r2), 0);
        assertEq(s_tempo.balanceOf(GUARD), 0);
    }

    /// @dev The guard's balance must be read per token: a check that only watched the first item's
    /// token would see no change here.
    function test_fulfillMany_blockedItemInSecondToken_revertsPayoutHeld() public {
        address r0 = makeAddr("r0");
        address r1 = makeAddr("r1");
        s_tempoB.setReceivePolicy(r1, s_settler, true);

        IFulfillmentProxy.Fulfillment[] memory params = new IFulfillmentProxy.Fulfillment[](2);
        params[0] = _f(keccak256("q0"), r0, address(s_tempo), 100);
        params[1] = _f(keccak256("q1"), r1, address(s_tempoB), 200);
        uint256 settlerBeforeA = s_tempo.balanceOf(s_settler);
        uint256 settlerBeforeB = s_tempoB.balanceOf(s_settler);

        vm.recordLogs();
        vm.expectRevert(_payoutHeld(address(s_tempoB), r1, 200));
        vm.prank(s_settler);
        s_fp.fulfillMany(params);

        _assertNoFulfilledEvents(vm.getRecordedLogs());
        assertEq(s_tempo.balanceOf(s_settler), settlerBeforeA);
        assertEq(s_tempoB.balanceOf(s_settler), settlerBeforeB);
        assertEq(s_tempo.balanceOf(r0), 0);
        assertEq(s_tempoB.balanceOf(r1), 0);
        assertEq(s_tempo.balanceOf(GUARD), 0);
        assertEq(s_tempoB.balanceOf(GUARD), 0);
    }

    // UNBLOCKED RECIPIENT ON A DIVERTING-CAPABLE TOKEN

    function test_fulfill_unblockedRecipientOnDivertingToken_delivers() public {
        // A policy blocking a different sender must not affect this settler's payout.
        s_tempo.setReceivePolicy(s_recipient, makeAddr("someoneElse"), true);
        uint256 settlerBefore = s_tempo.balanceOf(s_settler);
        IFulfillmentProxy.Fulfillment memory params = _f(DEFAULT_QUOTE_HASH, s_recipient, address(s_tempo), AMOUNT);

        vm.expectEmit(true, true, true, true, address(s_fp));
        emit IFulfillmentProxy.Fulfilled(
            params.quoteHash, s_settler, params.to, params.token, params.amount, block.timestamp
        );
        vm.prank(s_settler);
        s_fp.fulfill(params);

        assertEq(s_tempo.balanceOf(s_recipient), AMOUNT);
        assertEq(s_tempo.balanceOf(s_settler), settlerBefore - AMOUNT);
        assertEq(s_tempo.balanceOf(GUARD), 0);
    }

    function test_fulfillMany_unblockedRecipientsOnDivertingToken_deliver() public {
        address r0 = makeAddr("r0");
        address r1 = makeAddr("r1");
        IFulfillmentProxy.Fulfillment[] memory params = new IFulfillmentProxy.Fulfillment[](3);
        params[0] = _f(keccak256("q0"), r0, address(s_tempo), 100);
        params[1] = _f(keccak256("q1"), r1, address(s_tempoB), 200);
        params[2] = _f(keccak256("q2"), r0, address(s_tempo), 300);
        uint256 settlerBeforeA = s_tempo.balanceOf(s_settler);
        uint256 settlerBeforeB = s_tempoB.balanceOf(s_settler);

        vm.expectEmit(true, true, true, true, address(s_fp));
        emit IFulfillmentProxy.FulfilledMany(params, s_settler, block.timestamp);
        vm.prank(s_settler);
        s_fp.fulfillMany(params);

        assertEq(s_tempo.balanceOf(r0), 400);
        assertEq(s_tempoB.balanceOf(r1), 200);
        assertEq(s_tempo.balanceOf(s_settler), settlerBeforeA - 400);
        assertEq(s_tempoB.balanceOf(s_settler), settlerBeforeB - 200);
        assertEq(s_tempo.balanceOf(GUARD), 0);
        assertEq(s_tempoB.balanceOf(GUARD), 0);
    }

    function test_strictFulfill_unblockedRecipientOnDivertingToken_delivers() public {
        uint256 settlerBefore = s_tempo.balanceOf(s_settler);
        IFulfillmentProxy.Fulfillment memory params = _f(DEFAULT_QUOTE_HASH, s_recipient, address(s_tempo), AMOUNT);

        vm.expectEmit(true, true, true, true, address(s_fp));
        emit IFulfillmentProxy.Fulfilled(
            params.quoteHash, s_settler, params.to, params.token, params.amount, block.timestamp
        );
        vm.prank(s_settler);
        s_fp.strictFulfill(params, block.timestamp + 1000);

        assertEq(s_tempo.balanceOf(s_recipient), AMOUNT);
        assertEq(s_tempo.balanceOf(s_settler), settlerBefore - AMOUNT);
        assertEq(s_tempo.balanceOf(GUARD), 0);
    }

    // GUARD ALREADY HOLDS A BALANCE
    // The rule is about the guard's balance changing during this payout, not about its absolute
    // value: earlier, unrelated held payouts must neither block nor mask a decision.

    function _fundGuardWithUnrelatedHeldPayout(uint256 amount) internal {
        address earlierPayer = makeAddr("earlierPayer");
        address earlierRecipient = makeAddr("earlierRecipient");
        s_tempo.mint(earlierPayer, amount);
        s_tempo.setReceivePolicy(earlierRecipient, earlierPayer, true);
        vm.prank(earlierPayer);
        assertTrue(s_tempo.transfer(earlierRecipient, amount));
        assertEq(s_tempo.balanceOf(GUARD), amount);
    }

    function test_fulfill_guardAlreadyFunded_cleanPayoutSucceeds() public {
        _fundGuardWithUnrelatedHeldPayout(5000);
        uint256 settlerBefore = s_tempo.balanceOf(s_settler);
        IFulfillmentProxy.Fulfillment memory params = _f(DEFAULT_QUOTE_HASH, s_recipient, address(s_tempo), AMOUNT);

        vm.expectEmit(true, true, true, true, address(s_fp));
        emit IFulfillmentProxy.Fulfilled(
            params.quoteHash, s_settler, params.to, params.token, params.amount, block.timestamp
        );
        vm.prank(s_settler);
        s_fp.fulfill(params);

        assertEq(s_tempo.balanceOf(s_recipient), AMOUNT);
        assertEq(s_tempo.balanceOf(s_settler), settlerBefore - AMOUNT);
        assertEq(s_tempo.balanceOf(GUARD), 5000);
    }

    function test_fulfill_guardAlreadyFunded_blockedPayoutRevertsPayoutHeld() public {
        _fundGuardWithUnrelatedHeldPayout(5000);
        s_tempo.setReceivePolicy(s_recipient, s_settler, true);
        uint256 settlerBefore = s_tempo.balanceOf(s_settler);

        vm.recordLogs();
        vm.expectRevert(_payoutHeld(address(s_tempo), s_recipient, AMOUNT));
        vm.prank(s_settler);
        s_fp.fulfill(_f(DEFAULT_QUOTE_HASH, s_recipient, address(s_tempo), AMOUNT));

        _assertNoFulfilledEvents(vm.getRecordedLogs());
        assertEq(s_tempo.balanceOf(s_settler), settlerBefore);
        assertEq(s_tempo.balanceOf(s_recipient), 0);
        assertEq(s_tempo.balanceOf(GUARD), 5000);
    }

    // VIRTUAL-ADDRESS RECIPIENT
    // balanceOf(virtualAddress) is always zero, so delivery cannot be judged by the recipient's
    // balance rising; the guard's balance is the signal that works for both kinds of recipient.

    function test_fulfill_virtualAddressUnblockedMaster_creditsMaster() public {
        address virtualAddr = makeAddr("virtual");
        address master = makeAddr("master");
        s_tempo.registerVirtualAddress(virtualAddr, master);
        uint256 settlerBefore = s_tempo.balanceOf(s_settler);
        IFulfillmentProxy.Fulfillment memory params = _f(DEFAULT_QUOTE_HASH, virtualAddr, address(s_tempo), AMOUNT);

        vm.expectEmit(true, true, true, true, address(s_fp));
        emit IFulfillmentProxy.Fulfilled(
            params.quoteHash, s_settler, params.to, params.token, params.amount, block.timestamp
        );
        vm.prank(s_settler);
        s_fp.fulfill(params);

        assertEq(s_tempo.balanceOf(master), AMOUNT);
        assertEq(s_tempo.balanceOf(virtualAddr), 0);
        assertEq(s_tempo.balanceOf(s_settler), settlerBefore - AMOUNT);
        assertEq(s_tempo.balanceOf(GUARD), 0);
    }

    function test_fulfillMany_virtualAddressUnblockedMaster_creditsMaster() public {
        address virtualAddr = makeAddr("virtual");
        address master = makeAddr("master");
        s_tempo.registerVirtualAddress(virtualAddr, master);
        uint256 settlerBefore = s_tempo.balanceOf(s_settler);

        IFulfillmentProxy.Fulfillment[] memory params = new IFulfillmentProxy.Fulfillment[](2);
        params[0] = _f(keccak256("q0"), virtualAddr, address(s_tempo), 100);
        params[1] = _f(keccak256("q1"), virtualAddr, address(s_tempo), 200);

        vm.expectEmit(true, true, true, true, address(s_fp));
        emit IFulfillmentProxy.FulfilledMany(params, s_settler, block.timestamp);
        vm.prank(s_settler);
        s_fp.fulfillMany(params);

        assertEq(s_tempo.balanceOf(master), 300);
        assertEq(s_tempo.balanceOf(virtualAddr), 0);
        assertEq(s_tempo.balanceOf(s_settler), settlerBefore - 300);
        assertEq(s_tempo.balanceOf(GUARD), 0);
    }

    function test_strictFulfill_virtualAddressUnblockedMaster_creditsMaster() public {
        address virtualAddr = makeAddr("virtual");
        address master = makeAddr("master");
        s_tempo.registerVirtualAddress(virtualAddr, master);
        uint256 settlerBefore = s_tempo.balanceOf(s_settler);
        IFulfillmentProxy.Fulfillment memory params = _f(DEFAULT_QUOTE_HASH, virtualAddr, address(s_tempo), AMOUNT);

        vm.expectEmit(true, true, true, true, address(s_fp));
        emit IFulfillmentProxy.Fulfilled(
            params.quoteHash, s_settler, params.to, params.token, params.amount, block.timestamp
        );
        vm.prank(s_settler);
        s_fp.strictFulfill(params, block.timestamp + 1000);

        assertEq(s_tempo.balanceOf(master), AMOUNT);
        assertEq(s_tempo.balanceOf(virtualAddr), 0);
        assertEq(s_tempo.balanceOf(s_settler), settlerBefore - AMOUNT);
        assertEq(s_tempo.balanceOf(GUARD), 0);
    }

    /// @dev The error names the address the caller passed (the virtual address), not the master the
    /// token resolved it to, so the caller can match it to its own request.
    function test_fulfill_virtualAddressBlockedMaster_revertsPayoutHeld() public {
        address virtualAddr = makeAddr("virtual");
        address master = makeAddr("master");
        s_tempo.registerVirtualAddress(virtualAddr, master);
        s_tempo.setReceivePolicy(master, s_settler, true);
        uint256 settlerBefore = s_tempo.balanceOf(s_settler);

        vm.recordLogs();
        vm.expectRevert(_payoutHeld(address(s_tempo), virtualAddr, AMOUNT));
        vm.prank(s_settler);
        s_fp.fulfill(_f(DEFAULT_QUOTE_HASH, virtualAddr, address(s_tempo), AMOUNT));

        _assertNoFulfilledEvents(vm.getRecordedLogs());
        assertEq(s_tempo.balanceOf(s_settler), settlerBefore);
        assertEq(s_tempo.balanceOf(master), 0);
        assertEq(s_tempo.balanceOf(GUARD), 0);
    }

    // ORDINARY ERC-20

    /// @dev On a token with no diversion, paying the guard address directly still raises its
    /// balance; a payout addressed to the guard is never a delivery to a real recipient.
    function test_fulfill_toGuardOnPlainToken_revertsPayoutHeld() public {
        uint256 settlerBefore = s_plain.balanceOf(s_settler);

        vm.recordLogs();
        vm.expectRevert(_payoutHeld(address(s_plain), GUARD, AMOUNT));
        vm.prank(s_settler);
        s_fp.fulfill(_f(DEFAULT_QUOTE_HASH, GUARD, address(s_plain), AMOUNT));

        _assertNoFulfilledEvents(vm.getRecordedLogs());
        assertEq(s_plain.balanceOf(s_settler), settlerBefore);
        assertEq(s_plain.balanceOf(GUARD), 0);
    }

    function test_fulfill_plainToken_delivers() public {
        uint256 settlerBefore = s_plain.balanceOf(s_settler);
        IFulfillmentProxy.Fulfillment memory params = _f(DEFAULT_QUOTE_HASH, s_recipient, address(s_plain), AMOUNT);

        vm.expectEmit(true, true, true, true, address(s_fp));
        emit IFulfillmentProxy.Fulfilled(
            params.quoteHash, s_settler, params.to, params.token, params.amount, block.timestamp
        );
        vm.prank(s_settler);
        s_fp.fulfill(params);

        assertEq(s_plain.balanceOf(s_recipient), AMOUNT);
        assertEq(s_plain.balanceOf(s_settler), settlerBefore - AMOUNT);
        assertEq(s_plain.balanceOf(address(s_fp)), 0);
    }

    function test_fulfillMany_plainToken_delivers() public {
        address r0 = makeAddr("r0");
        address r1 = makeAddr("r1");
        IFulfillmentProxy.Fulfillment[] memory params = new IFulfillmentProxy.Fulfillment[](2);
        params[0] = _f(keccak256("q0"), r0, address(s_plain), 100);
        params[1] = _f(keccak256("q1"), r1, address(s_plain), 200);
        uint256 settlerBefore = s_plain.balanceOf(s_settler);

        vm.expectEmit(true, true, true, true, address(s_fp));
        emit IFulfillmentProxy.FulfilledMany(params, s_settler, block.timestamp);
        vm.prank(s_settler);
        s_fp.fulfillMany(params);

        assertEq(s_plain.balanceOf(r0), 100);
        assertEq(s_plain.balanceOf(r1), 200);
        assertEq(s_plain.balanceOf(s_settler), settlerBefore - 300);
    }

    function test_strictFulfill_plainToken_delivers() public {
        uint256 settlerBefore = s_plain.balanceOf(s_settler);
        IFulfillmentProxy.Fulfillment memory params = _f(DEFAULT_QUOTE_HASH, s_recipient, address(s_plain), AMOUNT);

        vm.expectEmit(true, true, true, true, address(s_fp));
        emit IFulfillmentProxy.Fulfilled(
            params.quoteHash, s_settler, params.to, params.token, params.amount, block.timestamp
        );
        vm.prank(s_settler);
        s_fp.strictFulfill(params, block.timestamp + 1000);

        assertEq(s_plain.balanceOf(s_recipient), AMOUNT);
        assertEq(s_plain.balanceOf(s_settler), settlerBefore - AMOUNT);
    }
}
