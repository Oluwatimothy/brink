import { DeployFunction } from "hardhat-deploy/types";
import { HardhatRuntimeEnvironment } from "hardhat/types";

const func: DeployFunction = async function (hre: HardhatRuntimeEnvironment) {
  const { deployer } = await hre.getNamedAccounts();
  const seconds = Number(process.env.ROUND_SECONDS ?? 75);
  const brink = await hre.deployments.deploy("Brink", { from: deployer, args: [deployer, seconds], log: true });
  console.log(`Brink: ${brink.address} (rounds of ${seconds}s)`);
};
export default func;
func.id = "deploy_brink";
func.tags = ["Brink"];
