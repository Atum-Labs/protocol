// SPDX-License-Identifier: MIT
pragma solidity 0.8.27;

import {ERC20} from "@openzeppelin/contracts/token/ERC20/ERC20.sol";
import {Ownable} from "@openzeppelin/contracts/access/Ownable.sol";
import {IMintable} from "./MockToken.sol";

/// @dev Deliberately not imported from src: if the address in src were wrong, the tests would still
/// model the real guard and fail.
address constant RECEIVE_POLICY_GUARD = 0xB10C000000000000000000000000000000000000;

/// @notice Models a Tempo TIP-20 token with TIP-1028 receive policies and TIP-1022 virtual addresses.
/// @dev The property that matters: a transfer the recipient's receive policy blocks does NOT revert.
/// It returns true, debits the sender, consumes the allowance, and credits RECEIVE_POLICY_GUARD in
/// place of the recipient, emitting Transfer(from, guard, amount) followed by TransferBlocked. A
/// non-reverting transferFrom is therefore not proof that the recipient was paid.
///
/// A virtual address forwards every credit to its master account and always reports a zero balance;
/// the master's receive policy is the one consulted.
///
/// A transfer addressed to the guard itself reverts with AddressReserved; the guard only ever
/// receives funds a receive policy diverted.
///
/// Unblocked transfers to ordinary addresses behave exactly like a plain ERC-20.
///
/// Known simplification: this token emits TransferBlocked(from, to, amount) itself, whereas Tempo
/// emits TransferBlocked from the guard with receipt fields (token, receiver, blockedNonce, amount,
/// receiptVersion, receipt). The proxy's check reads only balances, never events, so the difference
/// does not affect what the suite proves.
contract ReceivePolicyToken is ERC20, Ownable, IMintable {
    /// @notice A transfer named the guard as its recipient; the guard is not a payable account.
    error AddressReserved();

    /// @notice Emitted after the Transfer to the guard whenever a receive policy diverts a payout.
    event TransferBlocked(address indexed from, address indexed to, uint256 amount);

    /// @notice s_blocks[recipient][sender] is true when recipient's policy refuses funds from sender.
    mapping(address recipient => mapping(address sender => bool)) public s_blocks;

    /// @notice Non-zero for a registered virtual address: the master account it forwards to.
    mapping(address virtualAddress => address master) public s_masterOf;

    constructor(string memory name, string memory symbol) ERC20(name, symbol) Ownable(msg.sender) {}

    function mint(address to, uint256 amount) public onlyOwner {
        _mint(to, amount);
    }

    function setReceivePolicy(address recipient, address sender, bool blocked) external {
        s_blocks[recipient][sender] = blocked;
    }

    function registerVirtualAddress(address virtualAddress, address master) external {
        s_masterOf[virtualAddress] = master;
    }

    function balanceOf(address account) public view override returns (uint256) {
        if (s_masterOf[account] != address(0)) {
            return 0;
        }
        return super.balanceOf(account);
    }

    function _update(address from, address to, uint256 value) internal override {
        // Mints and burns are not subject to receive policies.
        if (from == address(0) || to == address(0)) {
            super._update(from, to, value);
            return;
        }
        if (to == RECEIVE_POLICY_GUARD) {
            revert AddressReserved();
        }
        address master = s_masterOf[to];
        address beneficiary = master == address(0) ? to : master;
        if (s_blocks[beneficiary][from]) {
            super._update(from, RECEIVE_POLICY_GUARD, value);
            emit TransferBlocked(from, to, value);
            return;
        }
        super._update(from, beneficiary, value);
    }
}
