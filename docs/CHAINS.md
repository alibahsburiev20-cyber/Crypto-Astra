# Денежные сети: USDC для новых пополнений, legacy TRON для поздних переводов

Этот документ фиксирует, какой токен принимает новый депозитный контур, как
выбирается его сеть и что остаётся от старого TRON-рельса. Он нормативный:
несовпадение кода, конфигурации и этого файла — дефект, а не повод молча принять
«похожий» токен.

## Коротко

- **Новые пополнения принимаются только в USDC на EVM:** BNB Chain и Polygon PoS.
  TRON-адреса новым игрокам не выдаются.
- BNB использует **Binance-Peg USD Coin**, 18 знаков; Polygon — **native USDC от
  Circle**, 6 знаков. Это разные контракты, а не взаимозаменяемые токены.
- Баланс — долларовый кредит в целых `micro` (`1 USD = 1 000 000 micro`). Старые
  строки `pay_ledger` остаются с прежним asset-тегом `USDT`; их поля, порядок,
  хеши и ссылки не переписываются. Фактические chain/asset/network депозита
  записываются в immutable `pay_deposit_metadata`.
- Ранее выданные TRON-адреса остаются в базе и продолжают сканироваться на поздние
  **USDT TRC-20** переводы. Это отдельный legacy-монитор, не выдача новых адресов.
- В конфигурации репозитория новые депозиты выбраны на mainnet: активная сеть
  BNB (`PAY_CHAIN=bsc`), список сканирования — BNB + Polygon. Выплаты, сбор,
  пул и автоматика выключены. Это состояние файлов репозитория, не подтверждение
  фактической конфигурации или деплоя Cloudflare.

## Актив, шкала и контракты

| Сеть | Новый актив | `chainId` mainnet / testnet | Знаков | Mainnet-контракт | Источник |
|---|---|---:|---:|---|---|
| BNB Chain (`bsc`) | Binance-Peg USD Coin | 56 / 97 | 18 | `0x8AC76a51cc950d9822D68b83fE1Ad97B32Cd580d` | закреплён в `worker/src/pay/evm/config.ts` и Signer |
| Polygon PoS (`polygon`) | Circle native USDC | 137 / 80002 | 6 | `0x3c499c542cEF5E3811e1192ce70d8cC03d5c3359` | закреплён в `worker/src/pay/evm/config.ts` и Signer |
| TRON (`tron`) | только исторический USDT | — | 6 | `USDT_MAINNET` в `worker/src/pay/tron/contracts.ts` | legacy-монитор старых адресов |

Mainnet-контракт определяется из проверенной конфигурации в коде. Значения
`PAY_USDC_CONTRACT*` и `SIGNER_EVM_USDC_CONTRACT*` **не переопределяют mainnet**.
Тестнет не имеет общего доверенного тестового USDC, поэтому там контракт должен
быть задан явно и в Worker, и в Signer:

- BNB testnet: `PAY_USDC_CONTRACT_BNB` (допустимо короткое legacy-имя
  `PAY_USDC_CONTRACT`, только для BNB) и `SIGNER_EVM_USDC_CONTRACT_BNB`
  (допустимо `SIGNER_EVM_USDC_CONTRACT`, только для BNB);
- Polygon Amoy: `PAY_USDC_CONTRACT_POL` и `SIGNER_EVM_USDC_CONTRACT_POL`;
- старые `PAY_EVM_CONTRACT*` и `SIGNER_EVM_CONTRACT*` настройки USDT намеренно
  игнорируются.

Шкала пересчитывается в `worker/src/pay/units.ts`: BNB raw amount с 18 знаками
нормализуется до USD-credit micro; Polygon с 6 знаками уже совпадает по точности.
Суммы с дробью меньше одного micro отбрасываются, а не округляются вверх.
Для новых EVM-зачислений idempotency key содержит chain:
`dep:<chain>:<txid>:<event_index>`. TRON сохраняет старый ключ
`dep:<txid>:<event_index>`.

## Как выбираются сети

```text
PAY_CHAIN=bsc                       # сеть по умолчанию в витрине и для новых заявок
PAY_EVM_CHAINS=bnb,polygon          # EVM-сети, которые cron сканирует
PAY_NETWORK=mainnet                 # mainnet; любое другое значение — testnet
```

`PAY_CHAIN` выбирает активную сеть по умолчанию; `PAY_EVM_CHAINS` — какие EVM
сети мониторить. На странице пополнения игрок может выбрать любую готовую сеть
из серверного списка. Новые адреса создаются отдельно для пары `(user, chain)`;
EVM-адреса выводятся из того же дерева ключей, но выделенный индекс хранится за
конкретной строкой и глобально уникален. Какую сеть сканировать, определяет
`pay_addresses.chain`, а не внешний вид `0x…`.

Источники настроек:

| Сеть/параметр | Worker | Поведение |
|---|---|---|
| Контракт BNB | `PAY_USDC_CONTRACT_BNB`; короткий `PAY_USDC_CONTRACT` — только BNB | mainnet закреплён в коде; явный override только для testnet |
| Контракт Polygon | `PAY_USDC_CONTRACT_POL` | mainnet закреплён в коде; testnet требует свой адрес |
| RPC BNB | `PAY_EVM_RPC_BNB`; короткий `PAY_EVM_RPC` — только BNB | публичный endpoint из `evm/config.ts` по умолчанию; production может задать свой |
| RPC Polygon | `PAY_EVM_RPC_POL` | никогда не наследует BNB RPC |
| Подтверждения | `PAY_EVM_CONFIRMATIONS_BNB` / `_POL` | пусто — сетевые значения из кода: 15/64 mainnet, 3/12 testnet |
| Сети для сканирования | `PAY_EVM_CHAINS` | по умолчанию только BNB; Polygon включается явно |

Неизвестная сеть или опечатка в `PAY_EVM_CHAINS` останавливает выдачу адресов и
сканирование, а не переключает Worker на «первую похожую» сеть. При отсутствии
тестового контракта сеть помечается неготовой (`bsc_usdc_contract_missing` или
`polygon_usdc_contract_missing`), и адрес для неё не выдаётся.

Signer аутентифицирует сеть по `chainId` подписываемой транзакции. В mainnet
allowlist USDC закреплён в `signer/src/index.ts`; в testnet нужны те же явные
USDC-контракты, что и у Worker. `SIGNER_EVM_CHAIN_IDS` разрешает сети по ID
(текущий шаблон mainnet — `56,137`; тестовые ID добавляются только в отдельном
тестовом окружении). Старые `SIGNER_EVM_CONTRACT*` не служат запасным allowlist.

## Депозитный и legacy-мониторы

### Новый EVM USDC-контур

Для каждой включённой сети cron использует её точный контракт, RPC, подтверждения
и курсор `(chain, contract)`. Он ищет `Transfer`, сопоставляет получателя с
адресом той же сети и передаёт в `creditDeposit` `asset: USDC`. Перевод USDC на
адрес другой сети, токен с другим контрактом или нативная монета не зачисляются.

### Старые TRON USDT-адреса

`worker/src/index.ts` запускает legacy-сканирование отдельно от EVM-сканера, по
всем сохранённым адресам с `chain='tron'`, включая архивные. Оно не зависит от
`PAY_CHAIN` и `DEPOSITS_ENABLED`, но требует включённого общего контура
`PAYMENTS_ENABLED`; не выключайте его, пока на старых адресах возможны поздние
переводы. `PAY_USDT_CONTRACT` — только legacy override этого TRON-монитора.
Новые маршруты адреса/QR отказываются выдавать TRON для депозита.

Успешный поздний перевод фиксируется в метаданных как `tron / USDT / network`,
но ledger append-only: никакой смены исторического idempotency key, `source_ref`,
`asset`, `prev_hash` или `hash` не происходит.

## Схема и сохранение истории

`worker/migrations/d1/0014_pay_deposit_metadata.sql` и runtime upgrade в
`worker/src/pay/schema.ts` приводят события к ключу `(chain, txid, event_index)`,
сохраняют первичный ключ `pay_deposits.id` и создают immutable-метаданные актива.
Старые депозиты заполняются историческим `USDT`, а не перекрашиваются в новый
токен. Пара `(chain, txid, event_index)` имеет полный, непчастичный UNIQUE index;
коррелированный поиск сети по адресу не меняет исторические значения. Тесты
сравнивают runtime-схему с применённой цепочкой миграций и отдельно проверяют
сохранение старой строки и ledger hash.

Runtime upgrade не означает, что миграция уже записана в production-журнал
`d1_migrations`. Перед любым remote apply нужно read-only сверить фактическую
схему и журнал миграций; не редактировать журнал и не применять SQL вручную при
расхождении. В этой задаче не выполнялись remote migration, деплой или live-
проверка Cloudflare.

## UI и API

`GET /pay/status.json` и `/pay/products.json` описывают новые EVM-сети и актив
USDC; `/pay/address.json` и QR возвращают выбранную сеть, точный контракт,
знаки и количество подтверждений. Скрыть неготовую сеть нельзя: она видна
неактивной с причиной, адрес по ней не выдаётся.

Баланс и история показывают USD-credit micro. Для новых депозитов история
отображает USDC и сеть из immutable metadata; для legacy-поступления — USDT/TRON.
Строки без metadata остаются историческими USDT по совместимости.

## Безопасные проверки

```bash
npm run typecheck
npm run typecheck:scripts
npx vitest run worker/test/unit/payChain.test.ts worker/test/unit/payPolygon.test.ts \
  worker/test/unit/paySchema.test.ts worker/test/unit/paySignerEvm.test.ts
npm run pay:rehearse -- --loopback
npm run pay:rehearse -- --loopback --chain polygon
```

Loopback не обращается к RPC и не отправляет транзакции; он проверяет склейку
сканирования, зачисления, заявок и подписи на локальной тестовой базе. Настоящий
testnet/mainnet прогон, секреты Signer и включение выплат — отдельный план и
отдельное письменное разрешение владельца.
