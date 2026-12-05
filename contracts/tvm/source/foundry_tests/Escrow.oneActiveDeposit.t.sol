// SPDX-License-Identifier: MIT
pragma solidity 0.8.23;

import {Test} from "forge-std/Test.sol";
import {IERC20} from "@openzeppelin/contracts/interfaces/IERC20.sol";
import {IPermit2} from "@alexroan/permit2-tron/contracts/interfaces/IPermit2.sol";
import {ISignatureTransfer} from "@alexroan/permit2-tron/contracts/interfaces/ISignatureTransfer.sol";
import {Escrow} from "../contracts/Escrow.sol";
import {IEscrow} from "../contracts/interfaces/IEscrow.sol";
import {TestHelpers} from "./helpers/TestHelpers.sol";
import {LocalPermit2} from "./helpers/LocalPermit2.sol";
import {DeployCoreContracts} from "../foundry_scripts/DeployCoreContracts.s.sol";
import {MockToken6DecimalsTransferReturnsFalse} from "./mock/MockToken.sol";

/// @notice Each (reserver, quoteHash) key remains consumed after release or refund.
contract EscrowOneActiveDepositTest is Test, TestHelpers {
    Escrow private s_escrow;
    IPermit2 private s_permit2;
    MockToken6DecimalsTransferReturnsFalse private s_token;

    address private settler = makeAddr("settler");
    address private depositor;
    uint256 private depositorPrivateKey;
    address private reserver;
    uint256 private reserverPrivateKey;
    address private otherReserver;
    uint256 private otherReserverPrivateKey;
    address private releaser;
    uint256 private releaserPrivateKey;

    uint256 private constant AMOUNT = 1000e6;

    function setUp() public {
        s_permit2 = LocalPermit2.etch();
        s_token = new MockToken6DecimalsTransferReturnsFalse("Test Token", "TEST");

        DeployCoreContracts deployCoreContracts = new DeployCoreContracts();
        (s_escrow,) = deployCoreContracts.run(IERC20(address(s_token)));

        address tokenConfig = makeAddr("tokenConfig");
        s_escrow.grantRole(s_escrow.TOKEN_CONFIG_ROLE(), tokenConfig);
        vm.startPrank(tokenConfig);
        s_escrow.allowToken(s_token, 6);
        s_escrow.setTokenFeeConfig(s_token, 20000, 0, 25000000);
        vm.stopPrank();

        (depositor, depositorPrivateKey) = makeAddrAndKey("depositor");
        (reserver, reserverPrivateKey) = makeAddrAndKey("reserver");
        (otherReserver, otherReserverPrivateKey) = makeAddrAndKey("otherReserver");
        (releaser, releaserPrivateKey) = makeAddrAndKey("releaser");

        s_token.mint(depositor, type(uint128).max);
        vm.prank(depositor);
        s_token.approve(address(s_permit2), type(uint256).max);
    }

    function _quote(string memory label) private pure returns (bytes32) {
        return keccak256(bytes(label));
    }

    /// @dev Built apart from submission so `vm.expectRevert` binds to `deposit`, not to the
    ///      DOMAIN_SEPARATOR read made while constructing the input.
    function _input(uint256 nonce, address who, uint256 whoKey, bytes32 quoteHash)
        private
        view
        returns (IEscrow.DepositInput memory input, bytes32 depositId)
    {
        (ISignatureTransfer.PermitTransferFrom memory permit, IEscrow.DepositWitness memory depositWitness) =
            _constructDepositPermitWitness(address(s_token), AMOUNT, who, releaser, nonce);
        bytes memory depositSignature =
            _constructDepositSignature(permit, depositWitness, s_permit2, address(s_escrow), depositorPrivateKey);
        depositId = expectedDepositId(permit, depositor, depositWitness, depositSignature);
        IEscrow.ReserveWitness memory reserveWitness = _constructReserveWitness(depositId, quoteHash, settler, AMOUNT);
        bytes memory reserveSignature = _constructReserveSignature(s_escrow, reserveWitness, whoKey);
        input = IEscrow.DepositInput({
            permit: permit,
            depositor: depositor,
            depositWitness: depositWitness,
            depositSignature: depositSignature,
            reserveWitness: reserveWitness,
            reserveSignature: reserveSignature
        });
    }

    function _submit(IEscrow.DepositInput memory input) private {
        vm.prank(settler);
        s_escrow.deposit(input);
    }

    function _deposit(uint256 nonce, address who, uint256 whoKey, bytes32 quoteHash) private returns (bytes32 id) {
        IEscrow.DepositInput memory input;
        (input, id) = _input(nonce, who, whoKey, quoteHash);
        _submit(input);
    }

    function _fee() private view returns (uint256) {
        return s_escrow.determineFee(AMOUNT, s_escrow.getTokenConfig(s_token));
    }

    function _release(bytes32 id, address who, bytes32 quoteHash) private {
        IEscrow.ReleaseWitness memory w = IEscrow.ReleaseWitness({
            depositId: id,
            quoteHash: quoteHash,
            depositRequestHash: DEFAULT_DEPOSIT_REQUEST_HASH,
            destinationHash: DEFAULT_DESTINATION_HASH,
            depositor: depositor,
            token: address(s_token),
            amount: AMOUNT,
            feeAmount: _fee(),
            reserver: who,
            releaser: releaser,
            settler: settler
        });
        releaseDeposit(s_escrow, w, releaserPrivateKey);
    }

    function _refund(bytes32 id, address who, bytes32 quoteHash) private {
        IEscrow.RefundWitness memory w = IEscrow.RefundWitness({
            depositId: id,
            quoteHash: quoteHash,
            depositRequestHash: DEFAULT_DEPOSIT_REQUEST_HASH,
            destinationHash: DEFAULT_DESTINATION_HASH,
            depositor: depositor,
            token: address(s_token),
            amount: AMOUNT,
            feeAmount: _fee(),
            reserver: who,
            releaser: releaser,
            settler: settler
        });
        refundDeposit(s_escrow, w, releaserPrivateKey);
    }

    // 1. a second active deposit with the same key reverts
    function test_secondActiveDepositSameKey_reverts() public {
        bytes32 q = _quote("q");
        bytes32 first = _deposit(10, reserver, reserverPrivateKey, q);

        (IEscrow.DepositInput memory input,) = _input(11, reserver, reserverPrivateKey, q);
        vm.expectRevert(abi.encodeWithSelector(IEscrow.QuoteHashAlreadyActive.selector, reserver, q, first));
        _submit(input);
    }

    // 2. the same key stays consumed after release
    function test_sameKeyRejectedAfterRelease() public {
        bytes32 q = _quote("q");
        bytes32 first = _deposit(10, reserver, reserverPrivateKey, q);
        _release(first, reserver, q);
        assertTrue(isDepositCompleted(s_escrow, first));

        (IEscrow.DepositInput memory input,) = _input(11, reserver, reserverPrivateKey, q);
        vm.expectRevert(abi.encodeWithSelector(IEscrow.QuoteHashAlreadyActive.selector, reserver, q, first));
        _submit(input);
    }

    // 3. the same key stays consumed after refund
    function test_sameKeyRejectedAfterRefund() public {
        bytes32 q = _quote("q");
        bytes32 first = _deposit(10, reserver, reserverPrivateKey, q);
        _refund(first, reserver, q);
        assertTrue(isDepositCompleted(s_escrow, first));

        (IEscrow.DepositInput memory input,) = _input(11, reserver, reserverPrivateKey, q);
        vm.expectRevert(abi.encodeWithSelector(IEscrow.QuoteHashAlreadyActive.selector, reserver, q, first));
        _submit(input);
    }

    // replaying a released deposit hits its own consumed key, and the error names that deposit
    function test_replayOfAReleasedDeposit_revertsNamingItsOwnId() public {
        bytes32 q = _quote("q");
        (IEscrow.DepositInput memory input, bytes32 first) = _input(10, reserver, reserverPrivateKey, q);
        _submit(input);
        _release(first, reserver, q);

        vm.expectRevert(abi.encodeWithSelector(IEscrow.QuoteHashAlreadyActive.selector, reserver, q, first));
        _submit(input);
    }

    // 4a. a different reserver with the same quote hash is unaffected
    function test_differentReserver_unaffected() public {
        bytes32 q = _quote("q");
        _deposit(10, reserver, reserverPrivateKey, q);
        bytes32 other = _deposit(11, otherReserver, otherReserverPrivateKey, q);
        assertFalse(isDepositCompleted(s_escrow, other));
    }

    // 4b. a different quote hash with the same reserver is unaffected
    function test_differentQuoteHash_unaffected() public {
        _deposit(10, reserver, reserverPrivateKey, _quote("q1"));
        bytes32 other = _deposit(11, reserver, reserverPrivateKey, _quote("q2"));
        assertFalse(isDepositCompleted(s_escrow, other));
    }

    // releasing one deposit preserves the other deposit's quote key
    function test_releaseDoesNotClearAnotherDepositsKey() public {
        bytes32 q1 = _quote("q1");
        bytes32 q2 = _quote("q2");
        bytes32 a = _deposit(10, reserver, reserverPrivateKey, q1);
        bytes32 b = _deposit(11, reserver, reserverPrivateKey, q2);
        _release(a, reserver, q1);

        (IEscrow.DepositInput memory input,) = _input(12, reserver, reserverPrivateKey, q2);
        vm.expectRevert(abi.encodeWithSelector(IEscrow.QuoteHashAlreadyActive.selector, reserver, q2, b));
        _submit(input);
    }
}
