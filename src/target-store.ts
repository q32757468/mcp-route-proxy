import { randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import {
  formatZodIssues,
  normalizeTargetList,
  TARGETS_SCHEMA_URL,
  TargetsFileSchema,
  type TargetsFileInput
} from './config-schema.js';
import type { DownstreamTargetConfig } from './types.js';

function isEnoentError(error: unknown): boolean {
  return Boolean(
    error &&
      typeof error === 'object' &&
      'code' in error &&
      (error as { code?: unknown }).code === 'ENOENT'
  );
}

/**
 * Persists dynamic downstream targets in a standalone JSON file with serialized atomic writes.
 */
export class TargetStore {
  readonly filePath: string;
  private writeQueue: Promise<void> = Promise.resolve();

  constructor(filePath: string) {
    this.filePath = path.resolve(filePath);
  }

  async load(): Promise<DownstreamTargetConfig[]> {
    let rawContent: string;
    try {
      rawContent = await readFile(this.filePath, 'utf8');
    } catch (error) {
      if (isEnoentError(error)) {
        return [];
      }
      throw new Error(
        `Failed to read targets file "${this.filePath}": ${error instanceof Error ? error.message : String(error)}`
      );
    }

    let parsedJson: unknown;
    try {
      parsedJson = JSON.parse(rawContent);
    } catch (error) {
      throw new Error(
        `Invalid JSON in targets file "${this.filePath}": ${error instanceof Error ? error.message : String(error)}`
      );
    }

    const validated = TargetsFileSchema.safeParse(parsedJson);
    if (!validated.success) {
      throw new Error(
        `Invalid targets file "${this.filePath}": ${formatZodIssues(validated.error.issues)}`
      );
    }

    return normalizeTargetList(validated.data.targets);
  }

  async save(targets: readonly DownstreamTargetConfig[]): Promise<void> {
    const snapshot = targets.map((target) => ({
      id: target.id,
      url: target.url
    }));

    const task = this.writeQueue.then(async () => {
      const dir = path.dirname(this.filePath);
      await mkdir(dir, { recursive: true });

      const payload: TargetsFileInput = {
        $schema: TARGETS_SCHEMA_URL,
        targets: snapshot
      };
      const serialized = JSON.stringify(payload, null, 2) + '\n';
      const tmpPath = path.join(
        dir,
        `.${path.basename(this.filePath)}.tmp-${process.pid}-${randomUUID()}`
      );

      try {
        await writeFile(tmpPath, serialized, 'utf8');
        await rename(tmpPath, this.filePath);
      } catch (error) {
        await unlink(tmpPath).catch(() => {});
        throw error;
      }
    });

    this.writeQueue = task.catch(() => {});
    return task;
  }
}
