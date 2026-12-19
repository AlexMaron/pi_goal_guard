# Telegram Hub

Автономный Node.js ≥ **22.13** (`node:sqlite`, `fetch`, без `npm` и LLM). Один процесс long polling Telegram Bot API. Устройства сами делают исходящий `POST /v1/sync`; хаб к ним не подключается. По умолчанию HTTP слушает `127.0.0.1:8787`. Хаб не запускает shell, не выполняет цель и не выбирает допустимые планы: **устройство обязано проверять разрешённые планы по локальному allowlist и применять все свои ограничения при исполнении любой команды**. `/start` передаёт только текст цели, а не код.

Хаб — только сервер. Чтобы подключить реальную сессию Pi, после запуска хаба выполните шаги [настройки клиента](../../README.md#опционально-telegram-хаб-и-клиент). Для интеграционных тестов живой бот не нужен.

## Настройка

1. Выделите отдельного бота в `@BotFather`. Узнайте **числовой Telegram user ID** владельца из доверенного источника. У бота должен быть ровно один потребитель `getUpdates` и не должно быть Telegram webhook. HTTPS reverse proxy ниже — **для устройств**, это не Telegram webhook. Откройте личный чат с ботом и отправьте `/start`, чтобы разрешить боту писать туда.
2. Сгенерируйте **отдельный** случайный ключ для каждого alias. Эта команда выводит 32 случайных байта в представлении base64url; повторите для каждого ключа. Не копируйте ключи в логи/репозиторий или командную строку клиента.

   ```sh
   node -e "console.log(require('node:crypto').randomBytes(32).toString('base64url'))"
   ```

3. Передайте процессу переменные окружения:

   | Переменная | Формат / default |
   |---|---|
   | `GG_TELEGRAM_OWNER_ID` | Один положительный десятичный целочисленный ID без знака и ведущих нулей (safe integer JS) |
   | `GG_TELEGRAM_BOT_TOKEN` | Токен `@BotFather`. Только env |
   | `GG_DEVICE_KEYS_JSON` | Непустой JSON-объект `alias:ключ`; alias `/^[a-z][a-z0-9_-]{0,31}$/`, разные ключи 32–4096 байт в синтаксисе Bearer (ASCII). Рекомендуются 32 случайных байта до кодирования |
   | `GG_HUB_HOST` | `127.0.0.1`; оставляйте loopback, в том числе за reverse proxy |
   | `GG_HUB_PORT` | `8787` |
   | `GG_HUB_DB` | `~/.gg-telegram-hub/hub.sqlite` (домашний каталог пользователя процесса) |

### Локально (PowerShell, из корня репозитория)

Здесь секреты вводятся скрыто и передаются только через окружение. Если клиент запускается отдельно, выдайте ему **только его ключ** и базовый адрес `http://127.0.0.1:8787`; не передавайте клиенту env бота или полный словарь.

```powershell
node --version
$env:GG_TELEGRAM_OWNER_ID = Read-Host 'Telegram user ID'
$env:GG_TELEGRAM_BOT_TOKEN = [System.Net.NetworkCredential]::new('', (Read-Host 'Bot token' -AsSecureString)).Password
$key = [System.Net.NetworkCredential]::new('', (Read-Host 'Device alpha key' -AsSecureString)).Password
$env:GG_DEVICE_KEYS_JSON = (@{ alpha = $key } | ConvertTo-Json -Compress)
Remove-Variable key
try { node .pi/telegram/hub.mjs }
finally { Remove-Item Env:GG_TELEGRAM_BOT_TOKEN, Env:GG_DEVICE_KEYS_JSON, Env:GG_TELEGRAM_OWNER_ID }
```

Локальный HTTP — только для клиента на том же хосте. Для удалённого клиента используйте HTTPS, не открывайте 8787 наружу. Хабу нужен исходящий HTTPS к `api.telegram.org`.

### VPS (Linux, systemd + Caddy)

Предполагаются установленный Node.js ≥22.13 по `/usr/bin/node` и установленный Caddy с системной службой. Замените `hub.example.org` своим доменом, направьте его DNS на VPS, разрешите входящие TCP 80 и 443 для ACME/TLS и оставьте 8787 закрытым. На VPS из каталога с исходниками:

```sh
/usr/bin/node --version
sudo useradd --system --user-group --home-dir /var/lib/gg-telegram-hub --shell /usr/sbin/nologin gg-telegram
sudo install -d -o root -g root -m 0755 /opt/gg-telegram-hub
sudo install -o root -g root -m 0644 .pi/telegram/hub.mjs .pi/telegram/store.mjs /opt/gg-telegram-hub/
sudo install -o root -g root -m 0600 /dev/null /etc/gg-telegram-hub.env
sudoedit /etc/gg-telegram-hub.env
```

Команда `install … /dev/null` — только при первом развёртывании. Содержимое `/etc/gg-telegram-hub.env` (замените значения; не коммитьте файл, не делайте shell `source`):

```ini
GG_TELEGRAM_OWNER_ID=OWNER_ID_HERE
GG_TELEGRAM_BOT_TOKEN=BOT_TOKEN_HERE
GG_DEVICE_KEYS_JSON='{"alpha":"ALPHA_KEY_HERE","beta":"BETA_KEY_HERE"}'
GG_HUB_HOST=127.0.0.1
GG_HUB_PORT=8787
GG_HUB_DB=/var/lib/gg-telegram-hub/hub.sqlite
```

Создайте `/etc/systemd/system/gg-telegram-hub.service` через `sudoedit`:

```ini
[Unit]
Description=Telegram device hub
After=network-online.target
Wants=network-online.target

[Service]
User=gg-telegram
Group=gg-telegram
EnvironmentFile=/etc/gg-telegram-hub.env
StateDirectory=gg-telegram-hub
StateDirectoryMode=0700
WorkingDirectory=/opt/gg-telegram-hub
ExecStart=/usr/bin/node /opt/gg-telegram-hub/hub.mjs
Restart=on-failure
RestartSec=5s
RestartPreventExitStatus=2
NoNewPrivileges=true
PrivateTmp=true
ProtectSystem=strict
ProtectHome=true
UMask=0077

[Install]
WantedBy=multi-user.target
```

Добавьте сайт в `/etc/caddy/Caddyfile` (`sudoedit`). Хабу требуется TLS на публичной стороне; не включайте журналирование заголовков, тела или пользовательских данных:

```caddyfile
hub.example.org {
    @sync {
        method POST
        path /v1/sync
    }
    handle @sync {
        reverse_proxy 127.0.0.1:8787
    }
    handle {
        respond 404
    }
}
```

```sh
sudo caddy validate --config /etc/caddy/Caddyfile
sudo systemctl reload caddy
sudo systemctl daemon-reload
sudo systemctl enable --now gg-telegram-hub
sudo systemctl status gg-telegram-hub
# Проверка маршрута без секрета: ожидается 401, сертификат проверяется curl.
curl -i -H 'Content-Type: application/json' --data '{}' https://hub.example.org/v1/sync
```

Устройству задайте базовый адрес `https://hub.example.org`, его alias и его ключ. Не отключайте проверку сертификата. После смены ключа обновите обе стороны и выполните `sudo systemctl restart gg-telegram-hub`.

## Контракт и поведение

- `POST /v1/sync`, `Authorization: Bearer <device-key>`, `Content-Type: application/json` (UTF-8). Пример **формы** тела без секретов:
  ```json
  {"device":"alpha","sessionId":"session-uuid","status":"ready","active":false,"events":[],"acks":[]}
  ```
  `status` до 500 символов; `active` — boolean. В каждом из `events` и `acks` не более 8 объектов. Событие: `{id, type, text}`, тип `stage_done|done|blocked|surrendered|error`; ACK: `{id, ok, text}`, где `ok` — boolean, а `id` — ID команды. `text` до 1000 символов. ID и `sessionId` непустые до 128 символов; без NUL и не только пробелы. Лимит тела 256 КиБ.
- HTTP 200: `{"commands":[]}` либо ровно одна **первая неподтверждённая** команда `{id, sessionId, action, arg, expiresAt}`. `expiresAt` — epoch ms; `action`: `status|stop|resume|start|plan`; `arg` пустой для первых трёх; цель — до 3000 кодовых единиц UTF-16; имя плана — 1–80 ASCII букв/цифр/`_`/`-`. На 200 клиент может убрать отправленные `acks` и `events`. Хаб подтверждает дубликаты, но хранит первый принятый результат; ACK невыданной/чужой команды игнорируется. На non-200 данные **не подтверждены**. `401` — ошибка ключа/alias, `409` — конфликт сессии, `400/413/415` — тело/лимит/тип запроса, `503` — ошибка записи.
- `sessionId` создаётся клиентом на одну сессию (например UUID); не генерируйте его заново на каждом heartbeat. Sync каждые **5 с**. В течение **15 с** с последнего валидного sync другой `sessionId` того же alias получает 409. После перехода на новую сессию прежняя не может вернуться. Команды привязаны к первоначальной сессии и никогда не переносятся. Хаб отменяет неподтверждённые команды при потере heartbeat; отданная ранее команда при этом **может уже выполняться**. Хаб сообщает об offline только если последний heartbeat был `active:true`, и один раз сообщает о восстановлении после такого уведомления. `/devices` показывает последний известный статус, а не свежий замер для offline.
- `/devices`, `/help` и голый `/start` не ставятся в очередь. `/status <alias>`, `/stop <alias>`, `/resume <alias>`, `/start <alias> <цель>` и `/plan <alias> <name>` принимаются только для online. Срок команды максимум **120 с**, в том числе с учётом времени Telegram-сообщения. Синхронизируйте часы (NTP). Команды ожидают ACK строго по порядку на каждом устройстве; `/stop` не перепрыгивает через прежние команды. При потере связи пользователю нужен независимый локальный способ остановки.
- «Принято в очередь» означает только SQLite commit. Итоговый ACK (успех или отказ) сообщает устройство; поздний ACK ранее выданной команде в той же сессии отмечается отдельно. Устройство **обязано дедуплицировать команды по `id`, проверять `sessionId` и `expiresAt` перед выполнением и повторять ACK без повторного действия**. Повторный sync может получить ту же команду, в т. ч. после перезапуска хаба или потери HTTP-ответа.
- Привязка к Telegram: `from.id == chat.id == GG_TELEGRAM_OWNER_ID`, `chat.type=private`, только оригинальное текстовое `message`; редактирования, пересылки и прочие типы update не исполняются. Хаб не печатает токены, тело запросов, исходные исключения или URL Bot API. Не допускайте секретов в целях, статусах, ACK и событиях: рабочие данные сохраняются в SQLite, статусы/ACK/события могут уйти в Telegram, а чат с ботом не end-to-end encrypted.

## Эксплуатация и пределы

- Один экземпляр на бота, один локальный постоянный диск для базы. Sidecar `<DB>.poller` использует SQLite-блокировку ядра, не удаляйте и не копируйте его поверх работающего экземпляра. Блокировка защищает одну базу, не координирует разные хосты/базы. Конфликт Telegram (`409`) или отказ bot credentials при polling (`401/404`) завершает процесс с кодом 2. Проверьте webhook, старые процессы и секрет; не включайте второй экземпляр для проверки. Не используйте сетевую ФС для SQLite.
- SQLite хранит offset, обработанные `update_id`, сессии, команды, ACK, события и outbox. База закреплена за ID бота и владельца; для другого бота/владельца заводите новую. При резервном копировании остановите сервис и копируйте всю согласованную SQLite-базу (`-wal`/`-shm` не отбрасывайте при активном WAL; либо используйте SQLite backup). Восстановление старого снимка откатывает дедупликацию; не относитесь к нему как к гарантии неповтора. Хранение истории не ротируется автоматически, следите за размером базы и местом.
- Outbox посылает сообщения по порядку, повторяет после временных ошибок с backoff и учитывает Telegram `retry_after`. Неразрешимый отказ (например, владелец заблокировал бота) задерживает следующие сообщения до устранения причины. При потере ответа после отправки Telegram возможен повтор уведомления, но не повторное помещение команды в очередь по тому же `update_id`. История и отложенные уведомления переживают рестарт; сеть/VPS/Telegram не дают гарантий немедленной доставки.
- Ключ устройства даёт возможность писать status/event/ACK и получать команды **только этого alias**. При подозрении на компрометацию остановите сервис/клиент, смените ключ; не переиспользуйте alias для другого устройства. При компрометации токена бота отзовите его в `@BotFather`, при компрометации аккаунта владельца остановите хаб. Защитите env, БД, резервные копии, доступ к процессу и аккаунту владельца (2FA).

## Проверка без реального Telegram и устройств

```sh
node --test .pi/tests/telegram-hub.test.mjs
```

Тесты используют только loopback, временную SQLite, мок Bot API и синтетические ключи двух устройств.
