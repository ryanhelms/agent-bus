export interface ValidateDeployOptions {
  siteDir?: string;
  allowTemplate?: boolean;
  checkSecrets?: boolean;
  skipRulebook?: boolean;
  skipDocs?: boolean;
}

export interface ValidateDeployResult {
  ok: boolean;
  needsConfiguration: boolean;
  needsUserAction: boolean;
  repoRoot: string;
  siteDir: string;
  repoSlug?: string | null;
  pluginName?: string;
  workerName?: string | null;
  customDomain?: string | null;
  vault?: { repository: string; file: string; workflow: string };
  missingSecrets: string[];
  missingActionsSecrets: string[];
  missingDependabotSecrets: string[];
  privateOrgPackages: string[];
  remediationCommands: string[];
  errors: string[];
  warnings: string[];
  checks: Array<Record<string, unknown>>;
}

export type DeployValidationResult = ValidateDeployResult;
export declare function extractRepoSlug(repoUrlOrRemote: string): string;
export declare function resolveRepoSlug(repoRoot: string, deployCfg?: Record<string, unknown>): string;
export declare function parseDependabotSecretRefs(dependabotPath: string): string[];
export declare function validateDeployConfig(options?: ValidateDeployOptions): ValidateDeployResult;
export declare function validateDeployConfigAsync(options?: ValidateDeployOptions): Promise<ValidateDeployResult>;
