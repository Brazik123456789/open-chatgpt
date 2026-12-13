# Собственные browser epochs v1

Узкий opt-in компонент [fork Issue #5](https://github.com/Brazik123456789/open-chatgpt/issues/5), parent [BrazikAI #54](https://github.com/Brazik123456789/BrazikAI/issues/54). Legacy остаётся default. OWN не принимает существующий CDP port, профиль или auth seed и никогда не переходит в legacy после ошибки.

## Три storage planes

Версионированный private JSON конфиг выбирается только через `CHATGPT_BRIDGE_OWNED_CONFIG`. Пример — [owned-browser-epochs.example.json](owned-browser-epochs.example.json); перед использованием нужны собственные private roots, API credential, executable и SHA-256. Пример не разрешает запуск. Сейчас browser/account/service/Telegram/VPS/SSH/bridge activation запрещены и NOT RUN.

- `identityRoot`: private settings identity, descriptor `authSeed {version:1, qualification:unqualified, exportImport:false}`, registry generations, исходные media receipts и logical conversation bindings.
- `operationsRoot`: отдельные durable operations/graph receipts, `active.json` account fence и UNKNOWN. Rotation не меняет этот root, не удаляет journal и не повторяет provider request. Маркер связывает journal с installation/account. BAI `chatgpt.profileStateDir/chatgpt.sqlite` — ещё один app journal внешней composition, не browser trash; его нельзя направлять в transient root.
- `transientRoot/epoch-<generated-id>`: только собственный новый process profile/bootstrap, tmp, cache, downloads, artifacts и staged uploads. Roots абсолютные, попарно не вложены и не равны; private directories `0700`. Драйвер получает только сгенерированные epoch paths. Непустой transient root без собственного identity marker не принимается. Существующие user profiles и ambient HOME не импортируются и не удаляются.

Одновременно действует один authority lock. После незавершённого процесса оставшийся lock/не-retired journal удерживает новую активацию: PID liveness и disconnect не являются разрешением удалить старые данные или начать новый writer. Автоматического удаления stale lock/старого process tree здесь нет; нужна отдельная операторская reconciliation с положительным stop evidence. Обычный graceful close снимает lock после попытки retirement. Settings/operations никогда не удаляются ради освобождения media quota.

## Конкретный OWN launch

`src/owned-chrome.js` проверяет SHA-256 явно настроенного executable и всегда вызывает fresh `spawn`. `--user-data-dir` направлен в новый epoch, CDP port выбирается Chrome (`0`) только на loopback. `HOME/TMPDIR/TEMP/TMP/XDG_CACHE_HOME/XDG_CONFIG_HOME` направлены в own transient directories; ambient credentials/environment не копируются. Только explicit `display` переносится для будущего headed Linux login.

Endpoint читается из ограниченного `DevToolsActivePort` **того же нового private process directory** при живом own ChildProcess handle. Нет проверки «порт уже жив — подключиться». Playwright `connectOverCDP` получает этот endpoint и public `artifactsDir` внутри epoch. В установленном source этот explicit root также становится default downloads/traces root, вместо parent `os.tmpdir()`; unsupported internal downloadsPath/tracesDir options не используются; затем вызывается **`browser.newContext({acceptDownloads:false,serviceWorkers:'block'})`**, а не `contexts()[0]`. Bootstrap persistent context тоже принадлежит новому процессу, но не используется для работы. Secrets/endpoint/absolute paths отсутствуют в public capabilities.

Source API сверены с установленным `playwright-core` 1.66.0 (types `BrowserType.connectOverCDP`, `Browser.newContext`) и [BrowserContext](https://playwright.dev/docs/api/class-browsercontext). Public `launchServer` не позволяет передать userDataDir; installed source создаёт его через parent `os.tmpdir()`, поэтому выбран явный own process launch. Конкретный Chrome build, CDP nonpersistent-context compatibility, headful login/display, sandbox/OS/keyring/cache/crash-dump placement, descendants и shutdown на host ещё **NOT RUN / UNQUALIFIED**. Source fake-contract tests не являются qualification настоящего browser process tree.

## Lifecycle и expiry

Состояния: `unprepared → login_required → active → draining → retiring → retired`; ошибки stop/delete приводят в `cleanup_failed`. До проверенного explicit status probe exact configured `session.account.id` — LOGIN_REQUIRED. Отсутствие account ID не подменяется email/user ID или guessed identity. Сам `loggedIn` не является переносимым auth seed. После retirement и нового generation снова LOGIN_REQUIRED.

Original receipt/source minimum expiry хранится durable; новая копия или новый epoch не получают новый срок для того же source. Более короткий receipt сокращает известные expiry. Admission выполняется до staging/payload read, а lease — до browser operation; Send повторно проверяется после durable callback непосредственно перед click. После original expiry новые staging/ASR/Send не допускаются. Ранее принятая операция получает конечный deadline: минимум часа с admission и original expiry + максимум два часа. Нельзя продлевать deadline refresh, rotation или новым ID. Scheduler закрывает admission и запускает retirement; при отказе остановки **нет** утверждения, что физические writers уже остановились.

Quota/min-free измеряет весь transient root, включая retired remnants, draining/retiring/cleanup_failed и staging, плюс conservative durable pending reservations. Оно не обнуляется при rotation. Неизвестные/оставшиеся bytes учитываются, но не становятся разрешённой целью удаления.

Retirement сначала закрывает admission и даёт bounded drain. Затем пытается закрыть все известные собственные writers. Успешный `context.close` сам по себе недостаточен: ожидается context close observation, закрытие известного Playwright client transport и положительный own process `exit`. Client disconnect отдельно не заменяет process exit. `kill(SIGTERM)`, `child.killed` и CDP disconnect не считаются exit proof. При отсутствии proof/delete failure root остаётся, состояние cleanup_failed удерживает новые admissions. Дочерние OS writers и все возможные browser copies **не квалифицированы**, поэтому all-copy capability не повышается. Journal UNKNOWN и original target сохраняются независимо от cleanup outcome.

Истёкшая media conversation не открывается заново; media binding старого epoch удерживается даже до срока до отдельной text-only rehydrate qualification. Неизвестная imported conversation тоже HELD. Не удаляются remote ChatGPT conversations. Recovery UNKNOWN без known original conversation ID или после original media expiry не сканирует и не открывает history; receipt/fence остаются.

## API и честные capabilities

`chrome.js` и CLI имеют explicit OWN branch. Будущий `login` в OWN режиме сохраняет только текущий live epoch и обслуживает тот же durable server; после закрытия войти придётся снова. Штатные raw ask/MCP/read-aloud/mutation пути в owned server удержаны: они не обходят durable admission. Legacy API не изменён.

`GET /api/brazikai/capabilities` в owned mode берёт **inert in-memory snapshot**: `ownedEpoch.version=1`, generation, enabled, identityVerified, epochState; authSeed unqualified/exportImport=false; copyInventory coverage=incomplete/allChildrenVerified=false; media=false. Он не вызывает status, login, navigation, launch или browser IO. Старые `durableAsk/uploadLineage/completeTranscription` flags и соответствующие legacy assertions сохранены; они не превращают owned media в qualified. Реальные OWN media upload-to-provider, ASR и generated downloads сейчас HELD до последующего qualification, даже при authenticated active context. Staging contract проверен отдельно fake fixtures.

Никаких guessed cookie allowlists, `storageState`, localStorage/IndexedDB/profile copying или auth continuity обещаний. [Playwright auth](https://playwright.dev/docs/auth) описывает чувствительное browser state, но не доказывает credential-only seed для ChatGPT. All-copy media TTL, сохранение login после rotation, account live acceptance и BAI immutable pin/composition — отдельные gates. BAI pins этим PR не меняются.

## Проверки

Обычные fake-driver/fake-clock/disposable filesystem fixtures покрывают fresh identity/context, inert capabilities, LOGIN_REQUIRED, expiry/deadline, original source minimum, quota всех states/min-free, finite drain, positive known stop, delete/stop failure HELD, account UNKNOWN/fence и original target через rotation, no legacy fallback. Concrete adapter проверяется fake spawn handle без запуска child/browser. Существующие operations/graph/transcription/upload tests и их assertions не ослаблены; новых adversarial/race/exploit/subprocess/childproof scripts нет. Fixtures не являются живой пользовательской приёмкой.

## Продолжение Issue #7: source v2 и оставшаяся host qualification

V1 выше — исторический bounded компонент. Для **новой** установки используйте пример v2: `accountSlotId` генерируется и атомарно сохраняется локально. Технический provider account ID от владельца не требуется. V1 identity/operations не переинтерпретируются как подтверждённый новый login: используйте отдельные fresh v2 roots. Удалять прежний UNKNOWN/journal ради migration нельзя.

На одном authenticated durable server:

1. `POST /api/brazikai/session/open` с optional `generation` явно открывает текущий OWN login page; после successful retirement создаёт новое пустое поколение. GET capabilities ничего не открывает.
2. Владелец вручную входит в этом окне, без передачи пароля системе.
3. `POST /api/brazikai/session/confirm` с `generation` и `expectedBindingRevision` читает auth session **этого** context и связывает observed `session.account.id` с local slot. Клиенту нельзя передать account ID. Первый binding получает revision1; последующий login обязан совпасть. Missing stable identity — `ACCOUNT_IDENTITY_UNAVAILABLE`, а не email guess. Stale revision/generation удерживаются до browser IO.

Open/prepare/retire/close сериализованы. Смена context немедленно инвалидирует cached ChatGPT page/lease; тот же server не использует умерший context. Повторный owner login не сбрасывает account UNKNOWN/fence и не повторяет старую операцию. Auth seed всё ещё unqualified/exportImport=false; бесшовная миграция auth не заявлена.

### Files и ASR

`owned-files.js` содержит исполняемую attachment path: после awaited selector lookup непосредственно перед `setInputFiles` проверяются effective recipe и original lease. Attach считается потенциально платным provider IO: durable sending boundary ставится **до** него. Неизвестный результат не становится разрешением повторить загрузку.

`owned-audio.js` декодирует полное audio в текущем context, делит у тихих мест и возвращает только план сегментов в Node. Каждый chunk передаётся **отдельным** awaited page call: Node проверяет original receipt/lease перед каждым вызовом; callback повторно проверяет original deadline после auth await непосредственно перед fetch. Полный first/middle/last текст и contiguous coverage обязательны. Ограничения decoder: максимум два часа и 16kHz mono representation; временные decoded buffers живут только в disposable context, после операции освобождаются. Файлы decoder за пределами namespace не создаются.

OWN `POST /api/brazikai/transcribe` принимает `{id,uploadId}` и возвращает `{operation}`. У него тот же durable queue/account fence, immutable request ID, before-first/every-upload sending receipt. Partial/lost outcome — UNKNOWN, без автоматического повторения chunks, выгрузки частичного prompt или сброса fence. Legacy endpoint/ответ сохранены отдельно. Final complete result хранит исходную lineage; TTL не обновляется после ожидания или rotation.

**Admission остаётся закрыт по умолчанию.** `mediaQualification` private config задаёт named producer, pinned Ed25519 public key и evidencePath. Подписанный host manifest связывает recipe/source/package-lock digest, executable SHA, platform/arch/layout, installation/local slot/observed account binding revision, observed/expiry и hashes отдельных receipts file/ASR/expiry/retirement/copy inventory. Unsigned, synthetic, expired, changed source/executable/account либо receipt drift не квалифицируются.

Manifest не доказывает текущую остановку детей. Дополнительно driver обязан иметь **тот же named live producer** и `verifyRetirement` interface. На retirement проверяется подписанный generation/epoch/nonce/PID/evidence-bound all-children/all-copies receipt перед удалением. Произвольные boolean fields, context close или main PID exit его не заменяют. Нынешний concrete Chrome adapter **не содержит такого host producer**, поэтому actual OWN media admission остаётся HELD; `allChildrenVerified=false` и copyInventory incomplete. В этой source работе не создавались host/proc/childproof scripts и не исполнялась live qualification. Это точная оставшаяся **задача кода/интеграции producer**, не owner blocker, который решается signed JSON, и не успешная приёмка files/voice на VPS. Узкий production lifecycle helper требует отдельного source contract архитектора и same-author followup в Issue7; текущий срез не закрывает Issue7. Generated downloads/read-aloud остаются unsupported.

### Proof и typed reads

`GET /api/brazikai/operations/:id/proof` выдаёт только durable **completed** ask proof, без browser IO даже после retirement. Отдельный private `operationsRoot/proofs` хранит полный normalized graph (до8MiB) с operationId/requestFingerprint/accountBindingRevision/epochGeneration/conversationId/user/answer node IDs и SHA256. В обычном operation record (<2MiB reader) только proof descriptor. Graph не обрезается ради успеха; слишком большой/incomplete graph не завершает операцию. UNKNOWN/ASR не получают выдуманного ask proof; current `exactTurnAnswer` guards сохранены. Raw attachments/cookies в proof отсутствуют.

`GET /api/brazikai/projects` — bounded typed projects read. Rename capability — `local-title-only`; raw remote rename/MCP/account mutations в OWN по-прежнему закрыты. BAI composition должна читать effective files/completeTranscription/mediaRecipe, а не наличие объекта media. BAI pin/immutable per-turn target/text checkpoint continuation реализуются отдельным BAI #54 PR, не этим fork change.

Quota учитывает logical и allocated disk usage (conservative max), pending reservations и min-free всего transient root. Каждые30 секунд scheduler наблюдает рост browser cache даже без новых uploads. Capacity/expiry закрывают admission и запускают bounded retirement; failed-delete bytes продолжают учитываться. Logical/allocated figures не являются обещанием физического securely erased disk или полноты неизвестных OS copies.

Source/ordinary synthetic fixtures покрывают v2 onboarding, context refresh, typed HTTP, direct attachment IO guard, полный ASR decoder/segments и expiry между chunks, durable ASR UNKNOWN/no replay, complete graph proof после retirement, quota growth и synthetic evidence denial. Это **не** real browser/login/text-file-fullvoice/stop-all-child qualification; BAI #54/#25 и stage1 остаются открыты.
