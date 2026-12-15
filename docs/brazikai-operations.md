# Надёжный account API BrazikAI

Новые bounded routes используют тот же private bearer, loopback listener и отдельный browser profile владельца. Они не запускают Chrome/login, не обрабатывают пароль/cookies/2FA и не вызывают платный OpenAI API.

- `GET /api/brazikai/capabilities`: фактический loggedIn/plan, недоступный model catalog, model/thinking selection false, durableAsk/completeTranscription/uploadLineage true, interrupt/steer/generatedDownloads false. Это не обещание доступных моделей или лимитов.
- `POST /api/brazikai/upload`: `{id,name,bytes,lineage:{sourceId,receivedAt,expiresAt}}`; bounded 20 MiB decoded / 30 MiB body. receivedAt/expiresAt — целые epoch milliseconds, срок не длиннее исходных семи дней; более короткий операторский срок сохраняется. Истёкшие/будущие receipts отклоняются. ID привязывает исходное имя, bytes и lineage неизменно. Поздняя копия сохраняет исходные receivedAt/expiresAt. Возвращаются path/hash/bytes/lineage.
- `POST /api/brazikai/transcribe`: `{uploadId}` — только committed upload ID, произвольные filesystem paths не принимаются. Все audio segments должны дать непустой текст; иначе весь запрос завершается ошибкой без отправки prompt. Успех возвращает text/seconds/chunks/complete:true/segments и исходный lineage. Segments имеют index/startSeconds/endSeconds/text, покрывают всю запись без пробелов. Expiry проверяется до и после ASR. Автоматического локального fallback нет.
- `POST /api/brazikai/ask`: `{id,prompt,conversationId?,projectId?,uploadIds?,metadata?}`. ID — `[a-zA-Z0-9_-]{1,100}`, prompt до 100000 symbols, до 10 committed upload IDs. projectId только для нового разговора и проверяется аккаунтом. Metadata (до 16000 JSON characters) сохраняется без преобразования. Unsupported options, включая model/think/temporary, отклоняются до UI. Ответ — `{operation}`.
- `GET /api/brazikai/operations/ID`: durable receipt и read-only reconciliation; никогда не вызывает ask/Send.

Operation states: `prepared` → `sending` → `completed`; ошибка до boundary — `rejected`, неоднозначная после boundary — `unknown`. `sending` fsync-ится непосредственно перед единственной попыткой click; после ошибки click нет Enter/retry. Callback IO может привести к false-positive unknown до фактического click — это безопасная консервативная граница. Marker `[BrazikAI receipt UUID]` добавляется в сообщение и виден в account history.

Success требует exact conversation ID, единственный exact user text/marker во всём graph и завершённый public assistant с `status=finished_successfully` в его parent-chain. `getConversation` возвращает полный `graph` (включая inactive branches) и active-path `messages` без удаления image-only, empty, hidden, tool/system nodes. Корреляция не пересекает другого user, opaque/missing/cyclic ancestry или предыдущую public response; неоднозначные branches и продолжающаяся работа остаются unknown. Receipt хранит user/answer message IDs и отдельные node IDs. Ответ HTTP сам по себе не доказательство. При lost response GET ищет точный marker в известном conversation или последних 100 conversations; не найденный/дублированный/частичный ответ остаётся unknown. Поиск ограничен: старый потерянный новый chat может потребовать ручной проверки владельца. Same-ID с тем же payload возвращает receipt без повторной отправки, другой payload — conflict. Prepared receipt после restart также не исполняется автоматически.

Одна server queue сериализует reliable asks. Exclusive durable active fence блокирует другие server instances и все unmanaged account mutations: asks/regenerate/rate/read-aloud/transcribe, pin/unpin/archive/unarchive/rename и deleteMemory пока исход не подтверждён. Browser-side draft/focus/origin guards сохраняются. Entry guards и центральный backend guard перед write verbs (с повторной проверкой после awaited page readiness) защищают также REST/MCP paths. GET/history и read-only search POST доступны при fence. Reconciliation не очищает fence активного живого sending процесса. Завершённый persisted receipt позволяет восстановить cleanup после crash. Удалять journal/active вручную ради resend нельзя.

В новых reliable asks image downloads отключены, чтобы отдельные generated media не обходили source-lineage policy. Browser profile/credentials не media и не участвуют в TTL. Bridge fsync-ит upload manifest до создания payload, включая crash staging; оператор BrazikAI обязан зарегистрировать upload/storage roots в семидневной policy и удалять media после source expiry, защищая активную обработку. Этот API сохраняет срок, но не заявляет работающий внешний TTL scheduler. Обычные legacy CLI/MCP filesystem пути не становятся автоматически lineage-qualified.

Offline fixtures выполняют настоящие serialized DOM/audio callbacks с fake DOM/decoder/backend и disposable filesystem/HTTP. Это не живая приёмка Chrome/account/model. Полный account login и live files/voice acceptance — отдельно владельцем.

## Strict OWN v2: target protocol 1 (Issue #9)

Legacy/default backend и явно выбранный исторический OWN v1 остаются отдельным protocol0. Они не принимают `expectedTarget`; новый BAI клиент требует именно v2/protocol1 и не откатывается к legacy после ошибки.

Инертный `GET capabilities` возвращает `ownedApi {schema:1,targetProtocol:1,availability,target,storage,limits}`. До подготовленного контекста и подтверждённого личного входа `availability=held`, target отсутствует. `storage` сообщает реальный общий `quotaBytes` всего transient root со всеми generations/remnants и `minFreeBytes`; это бюджет только backend, а не второй полный лимит для BAI originals. BAI должен выделить обеим частям явные доли одного операторского бюджета. `limits` сообщает 20 MiB upload, максимум исходных семи суток и не более двух часов active deferral после expiry. Эти поля не создают настройки TTL для пользователя. `mediaRecipe/files/completeTranscription` остаются прежними фактическими qualification gates: наличие target не означает готовность media/ASR.

`target = {schema:1,epochId,generation,accountBindingRevision,namespaceBinding}`. Digest namespaceBinding вычисляется сервером из зарегистрированного producer descriptor (включая его source/helper/executable bindings), installation/slot, epoch и durable account binding revision. Это не путь и не утверждение клиента. Account ID, cookie, токен, CDP endpoint и абсолютный namespace path не публикуются в descriptor. Getter не запускает browser/helper, не читает auth session и не меняет journal.

Каждый новый `upload`, `ask` и durable `transcribe` обязан передать точный `expectedTarget`. Проверка выполняется до первой journal/staging записи, после awaited expiry ACK/status/projects, при admission lease и непосредственно перед поддержанными attach/Send/ASR chunk IO. Missing/stale/mismatched target возвращает HTTP409 с `definite:true,notDispatched:true` до dispatch. Если target меняется после допустимой initial preparation, queued operation заканчивается `rejected` до provider IO; после attach/Send/частичного ASR — консервативный `unknown` с прежним fence, без повторения.

Strict upload manifest и receipt содержат `uploadId,expectedTarget,path,sha256,bytes,lineage`. Target берётся из фактической текущей namespace authority, оригинальный expiry не продлевается. Изменённый target, старый epoch root, receipt другого поколения и прежний upload ID не разрешают новую запись/передачу. Absolute receipt path используется только private composition и сам по себе ничего не квалифицирует. Никакой BAI scheduler не должен удалять backend transient root: им управляет только собственный all-child retirement barrier.

Durable ask input/fingerprint и graph proof сохраняют expectedTarget неизменно; ASR input/fingerprint и operation lease — тоже. Exact same-ID historical request возвращает прежний receipt без нового provider IO, даже после rotation. Новый target при том же ID — conflict. Старый source511 receipt без target доступен только как exact historical read, его fingerprint не переписывается; missing target для нового ID запрещён. UNKNOWN не сбрасывается, не повторяется и не превращается в успех при смене generation.

Source/artifact qualification: explicit build manifest дополнительно содержит полный перечень JS admission/runtime source hashes и CI checkout commit. Старый artifact после изменения этих source не принимается. Ubuntu24.04/glibc2.39, C protocol, custody, deadline и all-child guards сохраняются. Новые ordinary in-process/HTTP fixtures не являются live Linux/Chrome/host qualification; такой запуск здесь NOT RUN.


## OWN catalog v1 (Issue #11)

`GET /api/brazikai/capabilities` декларирует `catalog` schema1 с маршрутами
`POST /api/brazikai/catalog/v1/list`, `/read`, `/attach`. Все запросы требуют
точный `expectedTarget` из текущего OWN descriptor. Допустимы `limit` 1..50,
`cursor` из предыдущего ответа; read/attach также требуют `conversationId`.
List возвращает `{schema,expectedTarget,data,nextCursor}` с title/updatedAt (ms),
remoteProjectId при наличии, status/canAttach. Read возвращает
`{schema,expectedTarget,conversation,currentNodeId,data,previousCursor,complete}`;
`data` содержит только публичные user/assistant сообщения активной ветки,
`unavailableAttachments:true` означает недоступное вложение. Graph, auth,
reasoning/system/tools и локальные пути в ответ не попадают. Cursor истории
привязан к текущей вершине ветки; изменение ветки удерживает старый cursor.

Read использует существующую вкладку без создания/навигации/login; проверяет
server-observed account до и после backend GET и target до/после ожиданий.
Unknown операции, busy, неполный graph/неоконченный ответ удерживают запрос.
`attach` — явный выбор существующего разговора: повторяет полную проверку и
сохраняет только локальную OWN привязку, сохраняя прежний media TTL. Он не
создаёт удалённый чат и не вызывает модель. Старые `/api/conversations` под
OWN по-прежнему закрыты; обычный getConversation без expectedTarget по-прежнему
требует существующую OWN привязку. Fixture PASS не является живой приёмкой.


Для JS-only изменений source/package receipt можно воспроизвести без Linux
запуска helper: `GITHUB_SHA=<clean-source-HEAD> node scripts/build-owned-supervisor.mjs
--reuse-artifact <accepted-manifest.json>`, затем `npm pack --json > package-inventory.json`.
Входной manifest/helper берётся из принятого неизменяемого artifact и сверяется с
его опубликованными SHA256; recipe проверяет helper digest/ELF, все native C/h
sources, flags и package lock. Новый manifest явно содержит
`build.profile=verified-helper-repackage`, digest прежнего manifest и исходный
helperBuild. Свежие JS source digests не выдают helper за вновь скомпилированный.
`node scripts/check-owned-package.mjs` проверяет распакованный архив статически
(на Linux либо с явными platform/arch для cross-platform qualification).
Host qualification, запуск producer, Chrome/login и пользовательская приёмка — NOT RUN.
