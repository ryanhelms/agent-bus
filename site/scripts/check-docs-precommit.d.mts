export interface StagedDocsParityResult {
  files: string[];
  publicCodeFiles: string[];
  docsFiles: string[];
  needsDocsValidation: boolean;
  needsRulebookCheck: boolean;
  missingDocsParity: boolean;
  bypassed: boolean;
}

export function evaluateStagedDocsParity(
  rawFiles: readonly string[],
  options?: { docsSyncOk?: boolean },
): StagedDocsParityResult;

export function checkVersionParity(repoRoot: string, stagedFiles: readonly string[]): string[];
