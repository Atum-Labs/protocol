// SPDX-License-Identifier: MIT
pragma solidity 0.8.27;

import {Test} from "forge-std/Test.sol";
import {Escrow} from "../src/Escrow.sol";
import {ITokenConfig} from "../src/interfaces/ITokenConfig.sol";
import {LocalPermit2} from "./helpers/LocalPermit2.sol";
import {DeployCoreContracts} from "../script/deploy/DeployCoreContracts.s.sol";

/// @notice Binds `contracts/conformance/fees/vectors.json` to `Escrow.determineFee`. The Solana
///         (`cross_vm_fee_parity_tests`) and Stellar (`test_fees.rs`) suites read the same file, so a
///         fee that drifts on one chain fails that chain's suite. The expected values come from
///         `regenerate_vectors.py`, not from this contract.
contract EscrowFeeVectorsTest is Test {
    string private constant FIXTURE_PATH = "../../conformance/fees/vectors.json";

    Escrow internal escrow;
    string internal json;

    function setUp() public {
        // Real Permit2, no RPC, as in Escrow.fees.t.sol; determineFee is pure and reads no other state.
        LocalPermit2.etch();
        DeployCoreContracts deployCoreContracts = new DeployCoreContracts();
        (escrow,) = deployCoreContracts.run();
        json = vm.readFile(FIXTURE_PATH);
    }

    function _key(uint256 i, string memory field) private pure returns (string memory) {
        return string.concat(".cases[", vm.toString(i), "].", field);
    }

    function test_determineFee_matches_the_shared_fee_vectors() public view {
        uint256 count = vm.parseJsonUint(json, ".case_count");
        assertEq(count, 252, "case_count");
        for (uint256 i = 0; i < count; i++) {
            uint256 decimals = vm.parseJsonUint(json, _key(i, "decimals"));
            uint256 pct = vm.parseUint(vm.parseJsonString(json, _key(i, "fee_percentage_6")));
            uint256 min6 = vm.parseUint(vm.parseJsonString(json, _key(i, "min_fee_6")));
            uint256 max6 = vm.parseUint(vm.parseJsonString(json, _key(i, "max_fee_6")));
            uint256 amount = vm.parseUint(vm.parseJsonString(json, _key(i, "amount")));
            ITokenConfig.TokenConfig memory config = ITokenConfig.TokenConfig({
                tokenDecimals: uint8(decimals),
                feePercentage6Decimals: uint88(pct),
                minFee6Decimals: uint80(min6),
                maxFee6Decimals: uint80(max6)
            });
            string memory ctx = string.concat(
                "case ",
                vm.toString(i),
                " decimals=",
                vm.toString(decimals),
                " amount=",
                vm.toString(amount),
                " pct=",
                vm.toString(pct),
                " min6=",
                vm.toString(min6),
                " max6=",
                vm.toString(max6)
            );

            if (vm.parseJsonBool(json, _key(i, "reverts"))) {
                try escrow.determineFee(amount, config) returns (uint256 fee) {
                    revert(string.concat("expected FeeExceedsDepositAmount, got fee ", vm.toString(fee), ": ", ctx));
                } catch (bytes memory reason) {
                    assertEq(bytes4(reason), ITokenConfig.FeeExceedsDepositAmount.selector, ctx);
                }
            } else {
                uint256 expected = vm.parseUint(vm.parseJsonString(json, _key(i, "fee")));
                assertEq(escrow.determineFee(amount, config), expected, ctx);
            }
        }
    }
}
