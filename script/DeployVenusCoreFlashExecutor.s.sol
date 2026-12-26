// SPDX-License-Identifier: MIT
pragma solidity 0.8.25;

import {VenusCoreFlashExecutor} from "../contracts/VenusCoreFlashExecutor.sol";

interface VmDeployVenusExecutor {
    function envAddress(string calldata name) external returns (address);
    function envBool(string calldata name) external returns (bool);
    function startBroadcast(address signer) external;
    function stopBroadcast() external;
}

interface ILiquidatorDeployCheck {
    function comptroller() external view returns (address);
}

contract DeployVenusCoreFlashExecutor {
    VmDeployVenusExecutor private constant vm =
        VmDeployVenusExecutor(address(uint160(uint256(keccak256("hevm cheat code")))));

    event ExecutorDeployed(
        address indexed executor,
        address indexed owner,
        address indexed unitroller,
        address liquidator
    );
    event ExecutorProfitRecipientConfigured(address indexed executor, address indexed recipient);

    function run() external returns (VenusCoreFlashExecutor executor) {
        require(block.chainid == 56, "wrong chain: BNB mainnet only");
        require(vm.envBool("CONFIRM_DEPLOY_VENUS_EXECUTOR"), "explicit deploy confirmation required");

        address unitroller = vm.envAddress("VENUS_UNITROLLER");
        address liquidator = vm.envAddress("VENUS_LIQUIDATOR");
        address expectedDeployer = vm.envAddress("VENUS_EXECUTOR_DEPLOYER");
        address profitRecipient = vm.envAddress("VENUS_EXECUTOR_PROFIT_RECIPIENT");

        require(unitroller != address(0) && unitroller.code.length != 0, "invalid Unitroller");
        require(liquidator != address(0) && liquidator.code.length != 0, "invalid Liquidator");
        require(expectedDeployer != address(0), "missing expected deployer");
        require(profitRecipient != address(0), "missing profit recipient");
        require(
            ILiquidatorDeployCheck(liquidator).comptroller() == unitroller,
            "Liquidator/Unitroller mismatch"
        );

        // Pin the broadcast sender to the address whose ownership is expected.
        // This avoids relying on Foundry's ambient default signer selection.
        vm.startBroadcast(expectedDeployer);
        executor = new VenusCoreFlashExecutor(unitroller, liquidator);
        executor.setProfitRecipient(profitRecipient);
        vm.stopBroadcast();

        require(executor.owner() == expectedDeployer, "deployer is not executor owner");
        require(address(executor.comptroller()) == unitroller, "Unitroller constructor mismatch");
        require(address(executor.liquidator()) == liquidator, "Liquidator constructor mismatch");
        require(executor.profitRecipient() == profitRecipient, "profit recipient configuration mismatch");

        emit ExecutorDeployed(address(executor), executor.owner(), unitroller, liquidator);
        emit ExecutorProfitRecipientConfigured(address(executor), profitRecipient);
    }
}
