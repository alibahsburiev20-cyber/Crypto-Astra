# Тестнет EVM-рельса: локальная репетиция и согласованный сетевой прогон

> **Текущая работа не разрешает отправлять транзакции.** Любой `--send` — даже
> в тестнете — требует отдельного письменного плана и одобрения владельца.
> Faucet, тестовые токены и зелёный loopback не дают такого разрешения. В этой
> задаче запускайте только `--loopback`.

Скрипт `scripts/pay-bsc-rehearsal.ts` (`npm run pay:rehearse`) проверяет BNB Chain
(testnet 97) и Polygon Amoy (80002). Новые EVM-пополнения принимаются как USDC;
баланс нормализуется в целые USD-credit micro. Тестовый ERC-20 должен иметь ту же
точность, что и выбранная сеть: 18 знаков для BNB Chain и 6 для Polygon.

## Режимы

| Режим | Что проверяет | Внешняя сеть |
|---|---|---|
| `--loopback` | склейку адреса, `Transfer`, зачисления, покупки, выплаты, подписи и квитанции на локальной БД с подставной нодой | не используется |
| без `--loopback` | конфигурацию и чтение событий/состояния через RPC; сам по себе не отправляет транзакцию | используется, поэтому запускать только по отдельно согласованному плану |
| `--send` | отправку тестовой транзакции | запрещён без отдельного письменного одобрения |

Безопасные локальные команды:

```bash
npm run pay:rehearse -- --loopback
npm run pay:rehearse -- --loopback --chain polygon
```

Loopback проверяет BNB Chain testnet (chain ID 97, 18 знаков) и Polygon Amoy
(chain ID 80002, 6 знаков). Он не требует seed/private key, не обращается к RPC,
не меняет Cloudflare и не пишет в remote D1. Локальный mock может пройти шаги
«broadcast» и «receipt» на подставной ноде; это не сетевой перевод.

На дату этой проверки обе команды прошли 41 шаг; три шага помечены `ПРОПУСК`
(живой ключ Signer, allowlist контракта Signer и sweep-plan), поэтому ожидаемый
код возврата — `2`, а не `0`. Код `2` сообщает о названных пропусках, а не о
готовности рельса к production.

## Контракты и testnet overrides

Mainnet USDC-контракты закреплены в `worker/src/pay/evm/config.ts` и Signer:

- BNB Chain: Binance-Peg USD Coin, 18 знаков,
  `0x8AC76a51cc950d9822D68b83fE1Ad97B32Cd580d`;
- Polygon PoS: Circle native USDC, 6 знаков,
  `0x3c499c542cEF5E3811e1192ce70d8cC03d5c3359`.

Mainnet-контракты нельзя менять env override. На testnet доверенного общего USDC
нет: для отдельного, предварительно одобренного сетевого прогона нужен свой
ERC-20 с `transfer(address,uint256)` и точностью выбранной сети. Один и тот же
адрес контракта должен быть явно задан в Worker и в Signer:

| Сеть | Worker token override | Worker RPC / confirmations | Signer token override |
|---|---|---|---|
| BNB testnet | `PAY_USDC_CONTRACT_BNB` (`PAY_USDC_CONTRACT` — совместимый короткий alias только для BNB) | `PAY_EVM_RPC_BNB` (`PAY_EVM_RPC` — BNB only), `PAY_EVM_CONFIRMATIONS_BNB` | `SIGNER_EVM_USDC_CONTRACT_BNB` (`SIGNER_EVM_USDC_CONTRACT` — BNB only) |
| Polygon Amoy | `PAY_USDC_CONTRACT_POL` | `PAY_EVM_RPC_POL`, `PAY_EVM_CONFIRMATIONS_POL` | `SIGNER_EVM_USDC_CONTRACT_POL` |

Старые `PAY_EVM_CONTRACT*` и `SIGNER_EVM_CONTRACT*` относятся к USDT-конфигурации
и не используются USDC-рельсом. Нельзя указать USDT-контракт под новым именем
USDC: тестовый контракт обязан быть проверен по своей сети и decimals.

При отдельном письменном разрешении на сетевое чтение переменные передаются
локальному процессу, не коммитятся и не помещаются в URL/логи:

```bash
PAY_CHAIN=bsc PAY_NETWORK=testnet PAY_EVM_CHAINS=bnb \
  PAY_USDC_CONTRACT_BNB=0x… PAY_EVM_RPC_BNB=https://… \
  npm run pay:rehearse -- --chain bsc --wait 600

PAY_CHAIN=polygon PAY_NETWORK=testnet PAY_EVM_CHAINS=polygon \
  PAY_USDC_CONTRACT_POL=0x… PAY_EVM_RPC_POL=https://… \
  npm run pay:rehearse -- --chain polygon --wait 600
```

`--wait` ждёт входящее событие и не подписывает/не отправляет токен. Этот режим
всё равно обращается к RPC; перед таким запуском требуется отдельное согласование
с владельцем. `PAY_HOT_ADDRESS` нужен полному сценарию выплат/сбора, но ключи
Signer держатся вне репозитория и не передаются скрипту.

## Что именно проверяется

| Шаг | Инвариант |
|---|---|
| Конфигурация | `PAY_CHAIN`, `PAY_NETWORK`, RPC и точный USDC-контракт соответствуют сети; testnet без контракта не готов (`bsc_usdc_contract_missing` / `polygon_usdc_contract_missing`) |
| Chain ID | BNB testnet = 97, Amoy = 80002; нода другой сети не принимается |
| Точность | 18 знаков BNB и 6 Polygon преобразуются в USD-credit micro без округления вверх |
| Адрес/сеть | EVM-адрес и `pay_addresses.chain` совпадают с сетью конкретного сканера |
| Депозит | зачисляется только подтверждённый `Transfer` точного USDC-контракта; ключ EVM-события содержит сеть |
| Исторический учёт | `pay_ledger` сохраняет asset-тег `USDT`, прежние ссылки и хеши; фактические chain/asset/network новых депозитов пишутся в immutable metadata |
| Покупка | цена берётся из серверного каталога, списание и entitlement идемпотентны |
| Выплата | проверяются `chainId`, контракт, `value=0`, calldata, получатель, сумма, газ, signing hash и nonce |
| Broadcast/recovery | хеш ноды сравнивается с хешем тела; неопределённый RPC-ответ не создаёт второй перевод |
| Receipt | проверяются статус и глубина подтверждений; revert не считается выплатой |
| Sweep plan | баланс USDC, сеть и нативный газ считаются отдельно; loopback не рассылает активы |
| Реестр | сумма баланса сходится с журналом, цепочка хешей цела |

Функции прогона используют рабочие модули (`scanEvmBlocks`, `applyEvmDeposits`,
EVM payout/recovery, `ensurePaySchema`) с подставным D1/RPC в loopback. В коде
могут сохраняться legacy-имена вроде `sendUsdtEvm` и `usdtMicro`; они не меняют
фактический EVM-актив: на BNB/Polygon это USDC, а исторический ledger asset
остаётся `USDT` для совместимости.

## Как читать результат

- `OK` — этот шаг сошёлся именно в запрошенном режиме.
- `ПРОПУСК` — шаг не проверен (например, живой Signer или сетевой receipt); это
  не считается «всё готово».
- `ПРОВАЛ` — найдено расхождение; не обходить его ручной подписью или записью.
- Код выхода `0` — все запрошенные шаги проверены; `2` — есть явно названные
  пропуски; `1` — найдено расхождение.

Loopback подтверждает только локальную склейку. Он не доказывает доступность
Cloudflare/RPC, правильность секретов, актуальность remote D1, миграций или
production-конфигурации.

## Границы и после прогона

`PAYMENTS_ENABLED`, `DEPOSITS_ENABLED`, `PAY_CHAIN`, `PAY_EVM_CHAINS`, контракты,
RPC, Signer allowlist, payout/sweep flags и `PAY_AUTORUN` в production не менять
по результату этого скрипта: каждое изменение требует отдельного письменного
решения. Не применять remote migrations, не деплоить и не запускать `--send` в
рамках этой инструкции без отдельного одобрения.

Новый адрес выдаётся только для EVM USDC-сети. Ранее выданные TRON/USDT-адреса
остаются в D1 и продолжают мониториться для поздних переводов; не удаляйте их и
не переписывайте ledger history.

Подробное описание контрактов и схемы — `docs/CHAINS.md`; порядок безопасных
операционных действий — `docs/ASTRA-PAY-RUNBOOK.md`.
