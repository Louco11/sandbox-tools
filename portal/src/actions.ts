/**
 * Действия владельца на главной. Кто решает за владельца (он сам, руководитель ушедшего, участник группы), проверяет
 * гейтвей по справочнику — здесь только понятная ошибка заранее. Личность до шага Б1 — заглушка SSO главной.
 * В гейтвей — токеном роли portal и подписанной личностью человека (X-Sandbox-Identity), в аудит — от его имени.
 */
import { GATEWAY_URL, IDENTITY_URL, PORTAL_TOKEN } from './config.ts';
import { gatewayTools, mainTools } from './data.ts';

/** Заголовки решения человека: токен роли главной плюс его подписанная личность, как её выдал identity. */
const asPerson = (actor: Person, extra: Record<string, string> = {}) => ({
  Authorization: `Bearer ${PORTAL_TOKEN}`,
  ...(actor.identity ? { 'X-Sandbox-Identity': actor.identity } : { 'X-Actor': actor.login }),
  ...extra,
});

/** Человек за кнопкой: логин для сообщений и его личность для гейтвея. */
export interface Person { login: string; identity: string | null }

/** Отзыв инстанса (прод или превью): гейтвей сразу отвечает 403, уборщик удаляет контейнер. Только владелец. */
export async function revokeInstance(actor: Person, instance: string): Promise<string> {
  const t = (await gatewayTools()).find((x) => x.name === instance);
  if (!t) throw new Error(`инстанс ${instance} не найден`);
  if (!t.owners.includes(actor.login)) throw new Error(`удалить ${instance} может только владелец (${t.owner}${t.owner_note ? `: ${t.owner_note}` : ''}), а не ${actor.login}`);
  if (t.revoked_at) return `${instance} уже отозван`;
  const res = await fetch(`${GATEWAY_URL}/v1/admin/tools/${encodeURIComponent(instance)}/revoke`, {
    method: 'POST', headers: asPerson(actor),
  });
  if (!res.ok) throw new Error(`гейтвей: ${res.status} ${await res.text()}`);
  const preview = instance.includes('--');
  return preview
    ? `Превью ${instance} отозвано; уборщик удалит контейнер в течение минуты. Новый пуш ветки поднимет его снова.`
    : `Прод-инстанс ${instance} отозван; уборщик удалит контейнер в течение минуты. Код останется в репозитории — удалите его кнопкой ниже.`;
}

/**
 * Удаление репозитория тула — то же решение владельца, что и отзыв прод-инстанса, но убирает и код.
 * Делает сервис личности админским токеном Gitea: у главной его нет. Кто решает за владельца,
 * проверяется там же — по списку владельцев из гейтвея, а не по имени владельца манифеста.
 */
export async function deleteToolRepo(actor: Person, tool: string): Promise<string> {
  if (!(await mainTools()).has(tool)) throw new Error(`тула ${tool} нет среди репозиториев тулов`);
  if (!actor.identity) throw new Error('нужен вход — удаление репозитория идёт под вашей личностью');
  const res = await fetch(`${IDENTITY_URL}/forge/repo/${encodeURIComponent(tool)}`, {
    method: 'DELETE',
    headers: { 'X-Sandbox-Identity': actor.identity },
    signal: AbortSignal.timeout(10_000),
  });
  const body = (await res.json().catch(() => ({}))) as { error?: string; deleted?: string };
  if (!res.ok) throw new Error(body.error ?? `сервис личности: ${res.status}`);
  return `Репозиторий ${body.deleted} удалён. Прод и превью этого тула отзовутся в течение минуты.`;
}

/** Явное продление владельцем — на ttl_days тула, не дальше потолка реестра (его держит гейтвей). */
export async function extendInstance(actor: Person, instance: string): Promise<string> {
  const t = (await gatewayTools()).find((x) => x.name === instance);
  if (!t) throw new Error(`инстанс ${instance} не найден`);
  if (!t.owners.includes(actor.login)) throw new Error(`продлить ${instance} может только владелец (${t.owner}${t.owner_note ? `: ${t.owner_note}` : ''}), а не ${actor.login}`);
  if (t.revoked_at) throw new Error(`${instance} отозван — продлить нельзя`);
  const days = (await mainTools()).get(instance)?.ttl_days ?? 30;
  const res = await fetch(`${GATEWAY_URL}/v1/admin/tools/${encodeURIComponent(instance)}/extend`, {
    method: 'POST', headers: asPerson(actor, { 'Content-Type': 'application/json' }),
    body: JSON.stringify({ days }),
  });
  if (!res.ok) throw new Error(`гейтвей: ${res.status} ${await res.text()}`);
  const { expires_at } = (await res.json()) as { expires_at: string };
  return `${instance} продлён до ${new Date(expires_at).toLocaleDateString('ru-RU')}`;
}
