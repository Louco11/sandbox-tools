/**
 * /new-tool — как подключить песочницу к своему агенту и собрать тул.
 *
 * Это единственное место, где человек узнаёт, что тул он заказывает не у разработчиков, а у своего агента:
 * MCP-сервер `sandbox` даёт агенту ровно те действия, которые песочница разрешает (реестр, скелет, проверка,
 * превью, PR) — и ничего сверх. Страница открыта всем вошедшим: тул может понадобиться кому угодно.
 */
import { DOMAIN } from '../config.ts';
import { esc, layout } from '../html.ts';

const code = (text: string) => `<pre class="pt-code">${esc(text)}</pre>`;

/** Инструменты сервера `sandbox`: то же, что агент увидит у себя, теми же именами. */
const TOOLS: [string, string][] = [
  ['list_sources', 'какие источники и права записи одобрены — из них и собирается тул'],
  ['scaffold_tool', 'создаёт репозиторий в Gitea и выдаёт шаблон, правила и базовую ревизию'],
  ['submit_revision', 'принимает исходники и записывает их в ветку превью'],
  ['get_revision_status', 'показывает статус CI, диагностику и ссылку на готовое превью для отправленной ревизии'],
  ['open_pull_request', 'открывает PR проверенной ревизии в main для одобрения человеком'],
];

export function renderNewTool(p: { actor: string | null; tools: number }): string {
  const suffix = process.env.SANDBOX_PORT_SUFFIX ?? ":18000";
  const endpoint = `${process.env.SANDBOX_SCHEME ?? "http"}://${DOMAIN}${suffix}/build/mcp`;

  const how = `<div class="sx-card pt-tool"><div class="pt-head"><h2>Как это работает</h2></div>
    <ol class="pt-steps">
      <li><b>Вы ставите задачу своему агенту.</b> Словами: что за процесс, какие данные нужны, кто будет пользоваться.</li>
      <li><b>Агент отправляет исходники через MCP.</b> Песочница проверяет манифест, запускает CI и выкатывает
        превью. Репозиторий и сборку обслуживает стенд.</li>
      <li><b>Вы смотрите превью и мержите PR.</b> Два решения человека на весь путь: одобрить источник в реестре
        (один раз, заранее) и посмотреть превью. Всё между ними — автоматика.</li>
    </ol>
    <div class="sx-muted">Сейчас в проде ${p.tools} тулов. Срок жизни у каждого свой: тул, которым перестали
      пользоваться, удаляется сам — поэтому пробовать не страшно.</div></div>`;

  const connect = `<div class="sx-card pt-tool"><div class="pt-head"><h2>1. Подключите MCP-сервер</h2></div>
    <div class="pt-sec">В <a href="/me">личном кабинете</a> выпустите личный ключ MCP. Для создания тулов нужна группа
      <code>sandbox-developers</code>.</div>
    <div class="pt-sec">Добавьте в настройках агента сервер <code>sandbox</code> с транспортом Streamable HTTP.</div>
    ${code(endpoint)}
    <div class="pt-sec">Укажите в настройках авторизации заголовок <code>Authorization: Bearer &lt;личный ключ MCP&gt;</code>.
      Ключ хранится в настройках подключения агента. Для работы достаточно клиента с поддержкой HTTP и Bearer-авторизации.</div></div>`;

  const what = `<div class="sx-card pt-tool"><div class="pt-head"><h2>Что агент сможет делать</h2>
      <span class="sx-muted">инструменты сервера <code>sandbox</code></span></div>
    <ul class="pt-list pt-defs">${TOOLS.map(([name, text]) => `<li><code>${esc(name)}</code><span class="sx-muted">${esc(text)}</span></li>`).join('')}</ul>
    <div class="sx-muted" style="margin-top:8px">Каждый тул — свой репозиторий <code>platform/&lt;тул&gt;</code> в Gitea: защищённый
      main, ветка превью, PR мержит человек. У этого сервера нет доступа к данным и нет служебных токенов
      гейтвея: он только готовит код и просит выкатку. Превью выкатывает деплоер после зелёного CI — тех же
      проверок, что и для любого коммита.</div></div>`;

  const ask = `<div class="sx-card pt-tool"><div class="pt-head"><h2>2. Поставьте задачу агенту</h2></div>
    <div>Достаточно задачи и четырёх уточнений — остальное он спросит сам:</div>
    ${code(`Собери тул в песочнице: <какой процесс он закрывает и что человек должен там делать>.
Данные: <что нужно видеть и что менять> — посмотри list_sources, чего не хватает, скажи.
Владелец: <логин>. Открыть: <группа или люди>. Срок: 30 дней.
Отправь исходники через submit_revision. Когда get_revision_status покажет готовое превью, дай мне ссылку.`)}
    <div class="sx-muted">Дальше вы открываете превью, говорите, что поправить, и, когда всё нравится, агент
      делает <code>open_pull_request</code>. Одобряете и мержите PR вы — после мержа тул появляется на
      <a href="/">главной</a> и живёт на <code>&lt;тул&gt;.${esc(DOMAIN)}${esc(suffix)}</code>.</div></div>`;

  const limits = `<div class="sx-card pt-tool"><div class="pt-head"><h2>Рамки, о которые агент споткнётся</h2>
      <span class="sx-muted">их проверяет машина, а не договорённость</span></div>
    <ul class="pt-list pt-defs">
      <li><span>Источник не из <a href="/sources">реестра</a> — сборка падает</span>
        <span class="sx-muted">добавить источник решает его хранитель, а не тул</span></li>
      <li><span>Данные — только через гейтвей</span>
        <span class="sx-muted">драйверов баз и выхода в сеть у тула нет</span></li>
      <li><span>Запись — по явному праву и с решением человека</span>
        <span class="sx-muted">агент только готовит, применяет — человек</span></li>
      <li><span>Тул открыт кругу, а не всем вошедшим</span>
        <span class="sx-muted">и не шире, чем разрешил хранитель источника</span></li>
      <li><span>У тула есть срок жизни</span>
        <span class="sx-muted">простаивающий удаляется вместе с ресурсами</span></li>
      <li><span><code>main</code> защищён</span>
        <span class="sx-muted">мерж — только человеком, после зелёного CI</span></li>
    </ul></div>`;

  const ready = `<div class="sx-card pt-tool"><div class="pt-head"><h2>А готовый тул — в свой чат</h2></div>
    <div>Это другая связка: тул подключается к агенту как набор действий над данными
      (<code>sandbox-&lt;тул&gt;</code>). Команда и конфиги — на странице самого тула, в разделе «Подключить
      к агенту»; сначала один раз <code>bin/sandbox-mcp login</code>, чтобы агент ходил от вашего имени.</div>
    <div class="pt-actions"><a class="sx-btn" href="/">Каталог тулов</a><a class="sx-btn" href="/sources">Какие есть данные</a></div></div>`;

  return layout({
    title: 'Создать тул', active: 'new-tool', actor: p.actor,
    lead: 'Тул собирает ваш агент, а не очередь разработки: подключите песочницу к нему как MCP-сервер.',
    body: `<div class="pt-grid pt-read">${how}${connect}${ask}${what}${limits}${ready}</div>`,
  });
}
