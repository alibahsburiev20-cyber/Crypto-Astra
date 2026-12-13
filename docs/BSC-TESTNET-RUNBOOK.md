# Тестнет EVM-рельса: локальная репетиция и согласованный сетевой прогон

> **Текущая задача не разрешает никаких переводов.** Настоящий или тестовый
> `--send` требует отдельного письменного плана и одобрения владельца. Faucet,
> тестовые токены и зелёный loopback не являются разрешением на отправку.
> До такого одобрения запускайте только `--loopback`.

Скрипт `scripts/pay-bsc-rehearsal.ts` (`npm run pay:rehearse`) проверяет BNB Chain
(97) и Polygon Amoy (80002). Новый EVM депозитный актив — USDC, а денежный учёт
нормализуется в USD-credit micro. Тестнет-токен должен иметь точность сети:
18 decimals для BNB, 6 для Polygon.

## Режимы

| Режим | Что проверяет | Сеть |
|---|---|---|
| `--loopback` | локальную склейку: адрес → `Transfer` → событие → USDC-зачисление → покупка → заявка → подпись → отправка в mock RPC → receipt | не нужна; в CI |
| без `--loopback` | те же функции через настоящий RPC, без отправки транзакции, если не указан `--send` | нужна доступность выбранного тестнет RPC |
| `--send` | настоящий тестнет transfer/payout | запрещён без отдельного одобрения владельца |

Безопасные локальные команды:

```bash
npm run pay:rehearse -- --loopback
npm run pay:rehearse -- --loopback --chain polygon
```

BNB loopback по умолчанию проверяет BNB Chain testnet (97), 18 знаков; Polygon
команда проверяет Amoy, chain ID 80002, 6 знаков. Loopback не обращается к сети,
не требует seed/private key и не изменяет Cloudflare.

## Контракты и testnet overrides

Mainnet USDC-контракты закреплены в `worker/src/pay/evm/config.ts` и Signer:

- BNB Chain: Binance-Peg USD Coin, 18 decimals,
  `0x8AC76a51cc950d9822D68b83fE1Ad97B32Cd580d`;
- Polygon PoS: Circle native USDC, 6 decimals,
  `0x3c499c542cEF5E3811e1192ce70d8cC03d5c3359`.

Mainnet env override не меняет эти адреса. У testnet нет общего доверенного
USDC: для отдельного, одобренного сетевого прогона нужен собственный ERC-20 с
`transfer(address,uint256)` и правильной точностью. Адрес явно передаётся
Worker и Signer:

| Сеть | Worker token override | Worker RPC/confirmations | Signer token override |
|---|---|---|---|
| BNB testnet | `PAY_USDC_CONTRACT_BNB` (короткое `PAY_USDC_CONTRACT` — BNB only) | `PAY_EVM_RPC_BNB` (короткое `PAY_EVM_RPC` — BNB only), `PAY_EVM_CONFIRMATIONS_BNB` | `SIGNER_EVM_USDC_CONTRACT_BNB` (короткое `SIGNER_EVM_USDC_CONTRACT` — BNB only) |
| Polygon Amoy | `PAY_USDC_CONTRACT_POL` | `PAY_EVM_RPC_POL`, `PAY_EVM_CONFIRMATIONS_POL` | `SIGNER_EVM_USDC_CONTRACT_POL` |

Старые `PAY_EVM_CONTRACT*` и `SIGNER_EVM_CONTRACT*` относятся к USDT и не
используются USDC-рельсом. Подстановка USDT-контракта с новым именем USDC — не
допустимая конфигурация.

Если владелец отдельно одобрит тестнет-репетицию, параметры можно передать
локальному скрипту через process environment (не коммитить их):

```bash
PAY_CHAIN=bsc PAY_NETWORK=testnet PAY_EVM_CHAINS=bnb \
  PAY_USDC_CONTRACT_BNB=0x… PAY_EVM_RPC_BNB=https://… \
  npm run pay:rehearse -- --chain bsc --wait 600

PAY_CHAIN=polygon PAY_NETWORK=testnet PAY_EVM_CHAINS=polygon \
  PAY_USDC_CONTRACT_POL=0x… PAY_EVM_RPC_POL=https://… \
  npm run pay:rehearse -- --chain polygon --wait 600
```

`--wait` только ждёт входящее событие; он не отправляет токен. `PAY_HOT_ADDRESS`
необходим только для полного сценария выплаты/сбора. Любые секреты для Signer
держите вне репозитория и не передавайте в URL, логи или чат.

## Что проверяется

| Шаг | Инвариант |
|---|---|
| Конфигурация | chain, network, RPC и USDC-контракт соответствуют выбранной сети; testnet без контракта не готов (`bsc_usdc_contract_missing` / `polygon_usdc_contract_missing`) |
| Chain ID | BNB testnet = 97, Amoy = 80002; нода другой сети не принимается |
| Десятичная точность | 18 decimals BNB и 6 Polygon переводятся в общие USD-credit micro без округления вверх |
| Адрес/получатель | EVM-адрес и сеть из `pay_addresses.chain` совпадают с тем, что сканирует конкретная рельса |
| Депозит | только точный USDC contract + подтверждённый `Transfer` зачисляется; chain-scoped ключ не удваивает событие |
| Ledger | баланс и журнал сходятся; прежний asset-тег/hash не меняются |
| Signer | chain ID, USDC `to`, `value=0`, calldata, сумма, газ и signing hash проверяются до подписи |
| Payout/recovery | mock receipt подтверждается, а неопределённый RPC-ответ не создаёт вторую транзакцию |
| Sweep plan | USDC баланс, сеть и нативный gas учитываются отдельно; loopback не рассылает активы |

Функции прогона используют настоящие worker-модули (`scanEvmBlocks`,
`applyEvmDeposits`, EVM payout/recovery и `ensurePaySchema`) с подставным D1/RPC
в loopback. В коде могут сохраняться legacy-имена вроде `sendUsdtEvm` и
`usdtMicro`; для EVM конфигурации это USDC контракт, а ledger balance — USD-credit.

## Как читать результат

- `OK` — этот шаг сошёлся в текущем режиме.
- `ПРОПУСК` — шаг не проверен (например, живой Signer или сетевой receipt); это
  не считается «всё готово».
- `ПРОВАЛ` — расхождение конфигурации или инварианта; не обходить его ручной
  записью/подписью.
- Код выхода `0` — все запрошенные шаги проверены; `2` — есть явно названные
  пропуски; `1` — найдено расхождение.

Loopback доказывает только локальную склейку. Он не доказывает доступность
Cloudflare/RPC, актуальность remote D1, правильность секретов или успешность
mainnet. Никакие production flags он не меняет.

## Границы и после прогона

`PAYMENTS_ENABLED`, `DEPOSITS_ENABLED`, `PAY_CHAIN`, `PAY_EVM_CHAINS`, контракты,
RPC, Signer allowlist, payout/sweep flags и `PAY_AUTORUN` в production не
переключать по результату скрипта: каждое изменение требует отдельного
письменного решения. Новый адрес выдаётся только для USDC EVM-сети. Уже
выданные TRON/USDT-адреса остаются в D1 и продолжают мониториться для поздних
переводов; удалять их или менять их ledger history нельзя.

Подробное описание контрактов и текущей схемы — `docs/CHAINS.md`; порядок
безопасных операционных решений — `docs/ASTRA-PAY-RUNBOOK.md`.
