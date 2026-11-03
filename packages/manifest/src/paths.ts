/**
 * Где CI берёт реестр источников и справочник.
 * Монорепозиторий платформы — свои registry/*.yaml (источник правды, всегда свежие).
 * Standalone-репозиторий тула — пакет @sandbox/registry: снимок, который деплоер публикует из main.
 * Окончательный допуск всё равно делает гейтвей по своей копии реестра; CI — предварительная проверка.
 */
import { existsSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';

export interface RegistryPaths {
  sources: string;
  directory: string;
}

export function resolveRegistryPaths(root: string): RegistryPaths {
  const local = { sources: join(root, 'registry', 'sources.yaml'), directory: join(root, 'registry', 'directory.yaml') };
  if (existsSync(local.sources)) return local;
  const pkg = createRequire(join(root, 'package.json'))('@sandbox/registry') as { sourcesPath: string; directoryPath: string };
  return { sources: pkg.sourcesPath, directory: pkg.directoryPath };
}
