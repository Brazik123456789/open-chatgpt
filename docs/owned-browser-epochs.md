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
