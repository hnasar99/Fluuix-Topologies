import { bundledBlueprint } from "./blueprint.generated.js";

/** Plutus language version the on-chain validators are compiled to. */
export const LANGUAGE_VERSION = "V3" as const;

export type Blueprint = {
  validators: { title: string; compiledCode: string; [key: string]: unknown }[];
  [key: string]: unknown;
};

export { bundledBlueprint };

export function hasBundledBlueprint(): boolean {
  return bundledBlueprint !== null;
}

export function findValidator(blueprint: Blueprint, suffix: string): string {
  const validator = blueprint.validators.find(
    (item) => item.title === suffix || item.title.endsWith(`.${suffix}`),
  );
  if (!validator) {
    const known = blueprint.validators.map((item) => item.title).join(", ");
    throw new Error(`Validator "${suffix}" not found in blueprint. Available: ${known}`);
  }
  return validator.compiledCode;
}

export function requireBlueprint(): Blueprint {
  if (bundledBlueprint === null) {
    throw new Error(
      "No blueprint was bundled. Run `just build` so on-chain writes blueprint/plutus.json, then rebuild the off-chain package.",
    );
  }
  return bundledBlueprint;
}
