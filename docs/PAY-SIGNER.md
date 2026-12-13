# Astra Pay Signer: конфигурация и границы подписи

Signer — отдельный Worker с секретами ключей. Основной Worker передаёт запрос
через service binding и получает адрес/подпись; seed и приватные ключи ему не
передаются.

## Состояние репозитория

Корневой `wrangler.toml` уже содержит binding `SIGNER` на `astra-pay-signer` и
настройки новых пополнений USDC. В файлах Worker включены `PAYMENTS_ENABLED`,
`DEPOSITS_ENABLED`, `PURCHASES_ENABLED`; активный депозитный рельс — BNB Chain,
список сканирования — BNB + Polygon. Выплаты, sweep, pool и `PAY_AUTORUN`
выключены. Эти файлы не подтверждают, что секреты существуют в Cloudflare или
что текущий production совпадает с репозиторием: в этой работе не выполнялись
деплой, remote migration или проверка Cloudflare.

Если основной Worker не видит binding `SIGNER` или секрет `SIGNER_TOKEN`, адрес
не выдаётся и маршрут отвечает `503 signer_not_configured`. Если в самом Signer
нет `SIGNER_SEED`, Signer отказывает с `seed_missing`; основной Worker сводит
ошибку binding-вызова к безопасному `502 signer_unavailable`. Не включайте деньги
на основании только конфигурационного файла.

## Секреты и service binding

В Cloudflare Worker `astra-pay-signer` секретами задаются:

| Имя | Назначение |
|---|---|
| `SIGNER_TOKEN` | случайное значение не короче 32 символов; такое же значение хранится секретом в основном Worker |
| `SIGNER_SEED` | hex seed для детерминированной деривации адресов; один seed используется для старых TRON и новых EVM-адресов |
| `SIGNER_PRIVATE_KEY` | приватный ключ hot wallet; используется для подписи EVM-переводов, когда выплаты отдельно включены |

Секреты не кладутся в git, D1, `[vars]` или браузер. В конфигурации сервиса
(`signer/wrangler.toml`) `workers_dev = false`: доступ предполагается через
Worker binding, а не публичный endpoint. Корневой `wrangler.toml` уже содержит:

```toml
[[services]]
binding = "SIGNER"
service = "astra-pay-signer"
```

Основному Worker всё ещё нужны секрет `SIGNER_TOKEN` и, для будущих выплат,
адрес горячего кошелька `PAY_HOT_ADDRESS` (это адрес, не приватный ключ). Перед
любой сменой или деплоем ключей — отдельное
согласование и сверка владельцем. Здесь никакие секреты не задавались.

## Адреса

`POST /address` получает `index` и `chain`. Для legacy TRON используется путь
`m/44'/195'/0'/0/i`; для EVM (`bsc`/`polygon`) — `m/44'/60'/0'/0/i`.
Индексы `pay_addresses.derivation_index` глобально уникальны и выделяются при
создании отдельной строки `(user, chain)`. Поэтому нельзя выводить сеть по виду
`0x…`, и адрес для каждой цепи должен браться из соответствующей строки базы.
Новые deposit-маршруты принимают только `bsc` и `polygon`; Signer сам по себе
не включает TRON для новых пополнений.

В успешном `GET /pay/address.json` игрок видит `0x…`, сеть, актив USDC,
контракт, decimals и confirmations. До ответа Signer маршрут проверяет, что
депозитный EVM-контракт разрешён, а сканер настроен именно на эту сеть. Старые
`T…`-адреса остаются в `pay_addresses` и сканируются отдельным legacy TRON
монитором; переиздавать или удалять их нельзя ради перехода на USDC.

## EVM USDC: allowlist по chainId

Mainnet-контракты закреплены в `signer/src/index.ts` через общую конфигурацию
сети и не могут быть подменены env override:

| Сеть | `chainId` mainnet / testnet | Контракт mainnet | Знаков |
|---|---:|---|---:|
| BNB Chain (`bsc`) | 56 / 97 | `0x8AC76a51cc950d9822D68b83fE1Ad97B32Cd580d` — Binance-Peg USD Coin | 18 |
| Polygon PoS | 137 / 80002 | `0x3c499c542cEF5E3811e1192ce70d8cC03d5c3359` — Circle native USDC | 6 |

Для testnet токена по умолчанию нет. Требуется явный контракт в обоих Worker:

| Настройка | Значение |
|---|---|
| `SIGNER_EVM_USDC_CONTRACT_BNB` | testnet USDC в BNB Chain; совместимое короткое `SIGNER_EVM_USDC_CONTRACT` относится только к BNB |
| `SIGNER_EVM_USDC_CONTRACT_POL` | testnet USDC в Polygon Amoy; не наследуется от BNB |
| `SIGNER_EVM_CHAIN_IDS` | chain IDs, которым разрешено подписывать; шаблон mainnet — `56,137`; testnet IDs добавлять только в изолированной testnet-конфигурации |
| `SIGNER_EVM_MAX_GAS_WEI_BNB` / `_POL` | потолок `maxFeePerGas` по сети; пусто — 20 gwei BNB и 300 gwei Polygon |
| `SIGNER_EVM_MAX_GAS_WEI` | общий legacy fallback для обеих сетей; не поднимать ради одной сети без проверки другой |
| `SIGNER_EVM_MAX_GAS_LIMIT` | потолок gas limit, по умолчанию 200 000 |
| `SIGNER_MAX_TX_MICRO` | предел суммы в USD-credit micro, шаблон — `100000000` (100 USD) |

Переменные `SIGNER_EVM_CONTRACT*` от прежнего USDT-рельса намеренно игнорируются.
Главный Worker также игнорирует старые `PAY_EVM_CONTRACT*`; testnet overrides
задаются только через `PAY_USDC_CONTRACT_*`. Mainnet в обеих сторонах должен
разрешать один и тот же закреплённый USDC-контракт. Неизвестный `chainId` получает
`chain_not_allowed`/`chain_unknown`; отсутствующий testnet-контракт —
`contract_misconfigured` (503). Несовпадение `to` с контрактом — отказ до подписи.

## Проверки EVM-транзакции

Перед подписью Signer:

- проверяет `chainId` по allowlist и выбирает контракт USDC по этому chain ID;
- разрешает только перевод токена `transfer(address,uint256)`: `to` должен быть
  точным контрактом USDC этой сети, `value` — ноль;
- проверяет газ, лимит суммы и совпадение получателя/суммы внутри `data` с полями
  запроса;
- сам пересобирает EIP-1559 signing hash и отказывает при несовпадении;
- для горячего кошелька использует `SIGNER_PRIVATE_KEY`, для сборки с депозитного
  адреса — соответствующий child key из `SIGNER_SEED` и сохранённый index.

У EVM-балансов и заявок внутренняя совместимость исторически использует имена
`usdt`/`hot_wallet_insufficient_usdt`; на BNB и Polygon фактический контракт
подписываемого токена — USDC. Деньги на игровом балансе — USD-credit micro,
независимо от 18/6 decimals токена.

## Legacy TRON и комиссия

Старые адреса TRON продолжают мониториться на поздние USDT TRC-20 переводы,
пока включён общий `PAYMENTS_ENABLED`. Это мониторинг входа, не включение выдачи
новых TRON-адресов или выплат. TRON-ключевой путь и старые payout-коды оставлены
для совместимости; текущая задача не включает TRON payouts.

Нативный gas-токен платится отдельно от USDC: BNB на BNB Chain и POL на Polygon.
Нехватка USDC сохраняет заявку `reserved`; нехватка gas получает общий совместимый
код `hot_wallet_no_bnb` (текст админки должен называть нативку выбранной сети).
Не включайте выплаты или автоматические отправки, пока владелец не согласовал
план и обе стороны Worker/Signer не проверены.

## EVM sweep: `/sign/evm/sweep`

EVM sweep подписывает USDC-перевод ключом адреса-источника, выведенным из
`SIGNER_SEED` и индекса в `pay_addresses`. Это отдельная опасная операция и по
умолчанию выключена:

| Имя | Назначение |
|---|---|
| `SIGNER_SWEEP_ENABLED` | `off` по умолчанию; включает только Signer-side EVM sweep |
| `SIGNER_SWEEP_DESTINATION` | единственный разрешённый `0x…` hot-wallet destination; должен совпадать с `PAY_HOT_ADDRESS` |
| `SIGNER_SWEEP_MAX_MICRO` | потолок одного sweep в USD-credit micro; шаблон — `1000000000` (1 000 USD) |

Signer сверяет chain ID, сеть, контракт, calldata `transfer`, destination, сумму,
индекс и восстановленный `from`. Запрос не может сам выбрать произвольный
получатель. TRON sweep в этом endpoint не выполняется. Worker-флаг
`SWEEP_ENABLED`, Signer-флаг и подтверждение владельца — отдельные условия;
ни один из них не следует включать только ради проверки интерфейса.

## Hot wallet и инструмент сверки адреса

EVM hot wallet должен быть адресом `0x…`, выведенным из того же
`SIGNER_PRIVATE_KEY`, что и адрес, который будет использовать Worker. Если этот
ключ также соответствует старому TRON hot address, форма адреса другая; для
нового EVM-рельса нужен именно `0x`-вариант и нативная монета нужной сети.

Проверка выводит публичные адреса, но не сам ключ. Введите секрет интерактивно,
чтобы он не попал в историю команд:

```bash
read -rs -p 'SIGNER_PRIVATE_KEY: ' SIGNER_PRIVATE_KEY
printf '\n'
export SIGNER_PRIVATE_KEY
npm run pay:hot-address -- --check "$PAY_HOT_ADDRESS" --chain bsc
unset SIGNER_PRIVATE_KEY
```

Утилита принимает `--chain bsc` для EVM-формата (включая Polygon) или `tron`;
она проверяет формат `0x…` и совпадение ключа, но не различает BNB Chain и
Polygon, потому что адрес EVM в обеих сетях один и тот же. Не копируйте seed/ключ
в URL, скриншоты, чат или журнал истории shell; владельцу следует использовать
защищённый ввод/менеджер секретов. Этот раздел не является разрешением на
mainnet подпись, пополнение кошелька или перевод.

## Чего Signer не делает

- Не хранит приватные ключи в D1 и не отдаёт их по API.
- Не публикуется в интернет: `workers_dev = false`, доступ только через binding.
- Не заменяет мультисиг; ключ Worker не должен быть единственным контролем средств.
- Не включает депозиты, выплаты, sweep или cron-автоматику одним только фактом
  наличия секрета.
