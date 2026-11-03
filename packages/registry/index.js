/**
 * Пути к yaml-файлам реестра внутри опубликованного пакета. Копии кладёт сюда публикатор
 * (infra/deployer/publish-packages.ts); источник правды — registry/ монорепозитория платформы.
 */
export const sourcesPath = new URL('./sources.yaml', import.meta.url).pathname;
export const directoryPath = new URL('./directory.yaml', import.meta.url).pathname;
