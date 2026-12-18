// SPDX-License-Identifier: MIT
pragma solidity 0.8.27;

import {IEscrow} from "./interfaces/IEscrow.sol";
import {ITokenConfig} from "./interfaces/ITokenConfig.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {MessageHashUtils} from "@openzeppelin/contracts/utils/cryptography/MessageHashUtils.sol";
import {SignatureChecker} from "@openzeppelin/contracts/utils/cryptography/SignatureChecker.sol";

/// @title EscrowReserveLib
/// @notice `Escrow.reserve()` and the reserve half of `Escrow.directDepositAndReserve()`, as an
///         external library the escrow delegatecalls (CORE-3048), and the fee formula both deposit
///         paths share.
/// @dev Here and not in `Escrow` for one reason only: EIP-170. The repo's optimizer profile
///      inlines every private helper, and with `reserve()` in the contract body `Escrow` is over the
///      limit. The ABI encoder and decoder for `ReserveInput` are the expensive part, which is why
///      the escrow hands over its RAW CALLDATA (`msg.data`) and this library decodes it:
///      passing the struct through would cost the escrow a second encoder. The live figures and
///      margin are in ONCHAIN_SPEC.md, "Contract size and the reserve library".
///
///      Runs under delegatecall, so `address(this)`, `block.chainid`, storage and the emitted
///      event are the escrow's; the escrow passes its storage mappings in. The reserve witness
///      typehash mirrors `Escrow`'s private one and test/EncodingExamples.verify.t.sol ties both
///      copies to their source.
library EscrowReserveLib {
    using SignatureChecker for address;
    using SafeERC20 for IERC20;

    // keccak256("ReserveWitness(bytes32 depositId,bytes32 quoteHash,address settler,uint256 sourceAmount)")
    bytes32 internal constant RESERVE_WITNESS_TYPE_HASH =
        0x231586e09714868d376f25b00c3a8dc8e307d350b64e22fbeb6578bb7bc6fd87;

    // Copies of `Escrow`'s private constants for `directDepositId`, tied to their source by
    // test/EncodingExamples.verify.t.sol like the reserve typehash above.
    // keccak256("DepositWitness(bytes32 depositRequestHash,string destination,address reserver,address releaser)")
    bytes32 internal constant DEPOSIT_WITNESS_TYPE_HASH =
        0x49bfb2c307c3a42001389497e5f5b9dc592052768c1f3cdf09aac3c58ec582b9;
    // keccak256("Escrow:directDeposit:v1")
    bytes32 internal constant DIRECT_DEPOSIT_DOMAIN_TAG =
        0x1068ed79299dece4fd0180347a11cf387785d59a06e33eaa740cd341b3134c97;

    /// @notice Derives the permanent key from the reserver and quote hash.
    function quoteKey(address reserver, bytes32 quoteHash) internal pure returns (bytes32 key) {
        // keccak256(abi.encode(reserver, quoteHash)), in scratch space: smaller than the abi encoder
        // and no memory allocation at each of its call sites
        assembly ("memory-safe") {
            mstore(0x00, reserver)
            mstore(0x20, quoteHash)
            key := keccak256(0x00, 0x40)
        }
    }

    /// @notice Permanently claims the quote key for this deposit.
    function claimQuote(
        mapping(bytes32 => bytes32) storage activeQuotes,
        address reserver,
        bytes32 quoteHash,
        bytes32 depositId
    ) internal {
        bytes32 key = quoteKey(reserver, quoteHash);
        bytes32 holder = activeQuotes[key];
        require(holder == bytes32(0), IEscrow.QuoteHashAlreadyActive(reserver, quoteHash, holder));
        activeQuotes[key] = depositId;
    }

    /// @notice The checks `Escrow.setTokenFeeConfig` and `allowTokenAndSetFeeConfig` run on a fee
    ///         config before storing it: percentage at most 100%, min not above max, a max fee needs
    ///         a percentage, and each fee representable in the token's decimals. Moved out of the
    ///         escrow, unchanged, to make room for the quote consumption check under EIP-170. Pure and
    ///         run by delegatecall, so the revert reasons are the escrow's own.
    function validateFeeConfig(uint8 tokenDecimals, uint88 feePercentage, uint80 minFee, uint80 maxFee) external pure {
        // 100% = 100_000_000 in 6-decimal precision (100 * 10^6)
        if (feePercentage > 100_000_000) {
            revert ITokenConfig.FeePercentageExceedsMaximum(feePercentage);
        }

        if (minFee > 0 && maxFee > 0) {
            require(minFee <= maxFee, ITokenConfig.MinFeeCannotBeGreaterThanMaxFee());
        }
        if (maxFee > 0 && feePercentage == 0) {
            revert ITokenConfig.FeePercentageCannotBeZeroWhenMaxFeeIsSet();
        }

        // This prevents silent rounding to zero for low-decimal tokens
        if (minFee > 0) {
            uint256 minFeeInTokenDecimals = (uint256(minFee) * (10 ** uint256(tokenDecimals))) / 1_000_000;
            if (minFeeInTokenDecimals == 0) {
                revert ITokenConfig.MinFeeNotRepresentable(minFee, tokenDecimals);
            }
        }

        if (maxFee > 0) {
            uint256 maxFeeInTokenDecimals = (uint256(maxFee) * (10 ** uint256(tokenDecimals))) / 1_000_000;
            if (maxFeeInTokenDecimals == 0) {
                revert ITokenConfig.MaxFeeNotRepresentable(maxFee, tokenDecimals);
            }
        }
    }

    /// @notice The protocol fee on `amount` under `tokenConfig`; `Escrow.determineFee` documents the
    ///         algorithm. One copy of the formula for both deposit paths: `Escrow.determineFee`
    ///         returns this, and `reserve` calls it directly because it runs under delegatecall.
    function fee(uint256 amount, ITokenConfig.TokenConfig memory tokenConfig)
        internal
        pure
        returns (uint256 feeAmount)
    {
        // If no amount, return 0
        if (amount == 0) {
            return 0;
        }

        // Calculate percentage fee using ceiling division (rounds up in protocol's favor)
        // Formula: ⌈(a × b) / c⌉ = (a × b + c - 1) / c
        if (tokenConfig.feePercentage6Decimals > 0) {
            feeAmount = (amount * tokenConfig.feePercentage6Decimals + 100_000_000 - 1) / 100_000_000;
        }

        // Minimum fee protection: scale minFee from 10^6 to token decimals
        if (tokenConfig.minFee6Decimals > 0) {
            uint256 minFee =
                (uint256(tokenConfig.minFee6Decimals) * (10 ** uint256(tokenConfig.tokenDecimals))) / 1_000_000;
            if (feeAmount < minFee) {
                feeAmount = minFee;
            }
        }

        // Cap the fee amount at the maximum fee amount (if configured)
        if (tokenConfig.maxFee6Decimals > 0) {
            uint256 maxFee =
                (uint256(tokenConfig.maxFee6Decimals) * (10 ** uint256(tokenConfig.tokenDecimals))) / 1_000_000;
            if (feeAmount > maxFee) {
                feeAmount = maxFee;
            }
        }

        // Ensure fee never exceeds deposit amount
        if (feeAmount >= amount) {
            revert ITokenConfig.FeeExceedsDepositAmount(amount, feeAmount);
        }
    }

    /// @notice Sets settler and quote on an unreserved direct deposit and charges the winning quote:
    ///         stores the charged amount and its fee and refunds the rest. See `IEscrow.reserve`, and
    ///         `IEscrow.directDepositAndReserve` for the atomic path.
    /// @dev One external entry for both escrow callers, so the escrow has one call site and keeps
    ///      its EIP-170 margin (ONCHAIN_SPEC.md, "Contract size and the reserve library"). `data` is
    ///      the escrow's whole calldata and its selector says which escrow function is running:
    ///      - `reserve()`: the rest is a `ReserveInput`, used as is.
    ///      - otherwise `directDepositAndReserve()`, the only other caller (an external library
    ///        function that writes state can only be reached by delegatecall, and only the escrow
    ///        links this library): the rest is a `DirectDepositAndReserveInput`, whose deposit the
    ///        escrow stored a moment earlier in the same call. This builds the `ReserveInput` that a
    ///        separate `reserve()` for that deposit would carry: depositor is the caller
    ///        (`msg.sender` is preserved under delegatecall and is the depositor `directDeposit`
    ///        recorded), token, amount and witness are the deposit's. The reserve witness must name
    ///        that deposit: the id is re-derived here exactly as `Escrow._directDepositId` derives
    ///        it, and a mismatch reverts `ReserveDepositIdMismatch`. Without it a caller holding an
    ///        older unreserved deposit with the same tuple (another nonce) could fund a new deposit
    ///        and reserve the older one, leaving the new one unreserved.
    ///      Both then run the same body, `_reserve`.
    /// @param hashes The escrow's active-deposit hash mapping
    /// @param activeQuotes The escrow's (reserver, quoteHash) -> last depositId mapping
    /// @param configs The escrow's current token config mapping, used only for the live allowlist check
    /// @param depositFeeConfigs Fee terms snapshotted at direct deposit, consumed on successful reserve
    /// @param data The escrow's calldata (`msg.data`), selector included
    /// @param domainSeparator The escrow's EIP-712 domain separator, for the reserver signature
    function reserve(
        mapping(bytes32 => bytes32) storage hashes,
        mapping(bytes32 => bytes32) storage activeQuotes,
        mapping(IERC20 => ITokenConfig.TokenConfig) storage configs,
        mapping(bytes32 => ITokenConfig.TokenConfig) storage depositFeeConfigs,
        bytes calldata data,
        bytes32 domainSeparator
    ) external {
        if (bytes4(data) == IEscrow.reserve.selector) {
            _reserve(
                hashes,
                activeQuotes,
                configs,
                depositFeeConfigs,
                abi.decode(data[4:], (IEscrow.ReserveInput)),
                domainSeparator
            );
        } else {
            IEscrow.DirectDepositAndReserveInput memory atomic =
                abi.decode(data[4:], (IEscrow.DirectDepositAndReserveInput));
            bytes32 depositId = directDepositId(msg.sender, atomic.deposit);
            require(
                atomic.reserveWitness.depositId == depositId,
                IEscrow.ReserveDepositIdMismatch(depositId, atomic.reserveWitness.depositId)
            );
            _reserve(
                hashes,
                activeQuotes,
                configs,
                depositFeeConfigs,
                IEscrow.ReserveInput({
                    depositor: msg.sender,
                    token: atomic.deposit.token,
                    amount: atomic.deposit.amount,
                    depositWitness: atomic.deposit.depositWitness,
                    reserveWitness: atomic.reserveWitness,
                    reserveSignature: atomic.reserveSignature
                }),
                domainSeparator
            );
        }
    }

    /// @notice The id `Escrow.directDeposit` derives for `deposit` made by `owner`: the copy of
    ///         `Escrow._directDepositId(owner, token, nonce, _depositWitnessHash(witness), amount)`
    ///         that runs here. See the derivation documented on `IEscrow.directDeposit`. Under
    ///         delegatecall `block.chainid` and `address(this)` are the escrow's, as in the original.
    function directDepositId(address owner, IEscrow.DirectDepositInput memory deposit) internal view returns (bytes32) {
        IEscrow.DepositWitness memory witness = deposit.depositWitness;
        bytes32 depositWitnessHash = keccak256(
            abi.encode(
                DEPOSIT_WITNESS_TYPE_HASH,
                witness.depositRequestHash,
                keccak256(bytes(witness.destination)),
                witness.reserver,
                witness.releaser
            )
        );
        return keccak256(
            abi.encode(
                DIRECT_DEPOSIT_DOMAIN_TAG,
                block.chainid,
                address(this),
                owner,
                deposit.token,
                deposit.nonce,
                depositWitnessHash,
                deposit.amount
            )
        );
    }

    /// @dev The body of `reserve`, for both of its callers.
    function _reserve(
        mapping(bytes32 => bytes32) storage hashes,
        mapping(bytes32 => bytes32) storage activeQuotes,
        mapping(IERC20 => ITokenConfig.TokenConfig) storage configs,
        mapping(bytes32 => ITokenConfig.TokenConfig) storage depositFeeConfigs,
        IEscrow.ReserveInput memory input,
        bytes32 domainSeparator
    ) private {
        bytes32 depositId = input.reserveWitness.depositId;
        bytes32 activeDepositHash = hashes[depositId];
        require(activeDepositHash != bytes32(0), IEscrow.DepositNotFound(depositId));

        bytes32 destinationHash = keccak256(bytes(input.depositWitness.destination));
        // The unreserved tuple, as `directDeposit` stored it. A deposit that is already reserved
        // hashes differently (quoteHash and settler set) and fails here like any wrong tuple. The
        // match is also all the binding the id needs: only `directDeposit` stores a tuple with a
        // zero quoteHash (`deposit()` rejects one), and it stores it under the id derived from
        // these same members, so the id is not re-derived here.
        IEscrow.ActiveDeposit memory activeDeposit = IEscrow.ActiveDeposit({
            depositor: input.depositor,
            quoteHash: bytes32(0),
            depositRequestHash: input.depositWitness.depositRequestHash,
            destinationHash: destinationHash,
            token: input.token,
            amount: input.amount,
            feeAmount: 0,
            reserver: input.depositWitness.reserver,
            releaser: input.depositWitness.releaser,
            settler: address(0)
        });
        bytes32 passedHash = keccak256(abi.encode(activeDeposit));
        require(activeDepositHash == passedHash, IEscrow.InvalidWitnessValues(depositId, activeDepositHash, passedHash));

        // The reserve-witness checks of the Permit2 path
        require(input.reserveWitness.settler != address(0), IEscrow.SettlerCannotBeZeroAddress());
        require(input.reserveWitness.quoteHash != bytes32(0), IEscrow.QuoteHashCannotBeEmpty());
        // The deposit is the payer's maximum; the winning quote charges at most that
        uint256 sourceAmount = input.reserveWitness.sourceAmount;
        require(sourceAmount != 0 && sourceAmount <= input.amount, IEscrow.InvalidSourceAmount());

        // The reserver signature, verified as `deposit()` verifies it
        bytes32 reserveWitnessHash = keccak256(
            abi.encode(
                RESERVE_WITNESS_TYPE_HASH,
                input.reserveWitness.depositId,
                input.reserveWitness.quoteHash,
                input.reserveWitness.settler,
                input.reserveWitness.sourceAmount
            )
        );
        require(
            input.depositWitness.reserver
                .isValidSignatureNow(
                    MessageHashUtils.toTypedDataHash(domainSeparator, reserveWitnessHash), input.reserveSignature
                ),
            IEscrow.InvalidSignature()
        );

        // Allowlisting remains a live admission check, but fee terms were fixed at deposit.
        require(configs[IERC20(input.token)].tokenDecimals != 0, ITokenConfig.TokenNotAllowed(IERC20(input.token)));
        ITokenConfig.TokenConfig memory tokenConfig = depositFeeConfigs[depositId];
        activeDeposit.feeAmount = fee(sourceAmount, tokenConfig);

        // A direct deposit consumes its quote key when it is reserved
        claimQuote(activeQuotes, input.depositWitness.reserver, input.reserveWitness.quoteHash, depositId);

        activeDeposit.amount = sourceAmount;
        activeDeposit.quoteHash = input.reserveWitness.quoteHash;
        activeDeposit.settler = input.reserveWitness.settler;
        hashes[depositId] = keccak256(abi.encode(activeDeposit));
        delete depositFeeConfigs[depositId];
        emit IEscrow.DepositReserved(
            depositId,
            input.reserveWitness.quoteHash,
            input.reserveWitness.settler,
            activeDeposit.amount,
            activeDeposit.feeAmount
        );

        // The overpayment goes back to the depositor last, after every state write: the transfer
        // hands control to the token
        if (sourceAmount < input.amount) {
            IERC20(input.token).safeTransfer(input.depositor, input.amount - sourceAmount);
        }
    }

    /// @notice Returns an unreserved deposit to its owner and clears its fee snapshot before transfer.
    /// @dev Runs under delegatecall, preserving the escrow's caller, storage and event address.
    function refundUnreserved(
        mapping(bytes32 => bytes32) storage hashes,
        mapping(bytes32 => ITokenConfig.TokenConfig) storage depositFeeConfigs,
        bytes calldata data
    ) external {
        IEscrow.RefundUnreservedInput memory input = abi.decode(data, (IEscrow.RefundUnreservedInput));
        bytes32 storedHash = hashes[input.depositId];
        require(storedHash != bytes32(0), IEscrow.DepositNotFound(input.depositId));
        IEscrow.ActiveDeposit memory activeDeposit = IEscrow.ActiveDeposit({
            depositor: msg.sender,
            quoteHash: bytes32(0),
            depositRequestHash: input.depositRequestHash,
            destinationHash: input.destinationHash,
            token: input.token,
            amount: input.amount,
            feeAmount: 0,
            reserver: input.reserver,
            releaser: input.releaser,
            settler: address(0)
        });
        bytes32 passedHash = keccak256(abi.encode(activeDeposit));
        require(storedHash == passedHash, IEscrow.InvalidWitnessValues(input.depositId, storedHash, passedHash));
        delete hashes[input.depositId];
        delete depositFeeConfigs[input.depositId];
        IERC20(input.token).safeTransfer(msg.sender, input.amount);
        emit IEscrow.Refunded(input.depositId, msg.sender, input.token, input.amount);
    }
}
