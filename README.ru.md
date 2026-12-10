# Numes → DeepSeek Harness

**Начните установку здесь: [полный пошаговый гайд](docs/SETUP.ru.md).**
[English](README.md) · [中文](README.zh.md) · [Full guide (EN)](docs/SETUP.md) · [完整设置指南 (中文)](docs/SETUP.zh.md) · [Changelog](CHANGELOG.md)

Два способа: настроить Numes в уже существующем DSH через `Settings → Models` с маршрутом `llm-pi-ai` — или поставить репозиторий как DSH bundle одной командой (динамический плагин [`tools/dsh-plugin.mjs`](tools/dsh-plugin.mjs), который сам обновляет список живых `:free` моделей в UI без перезапуска DSH).

**Установка одной командой как DSH bundle (рекомендуется):**
```
dsh plugin --profile desktop add github:wwewtech/numes-deepseek-harness
```
Бандл добавит плагин `numes-free-plugin` через `- insert:` в `cordis.patch.yml` **без перезаписи `llm-pi-ai` и существующих провайдеров** и без фейковых API-ключей. Если локальный прокси на `127.0.0.1:8787` запущен — плагин подключится к нему; если нет, а `NUMES_API_KEY` (или `~/.dsh/.credentials.yaml`) задан — поднимет встроенный failover-прокси сам. Живые `:free` модели и бейдж `$0 · N live` в пикере DSH обновляются автоматически по событию `llm/models-updated`.

## Краткая установка

1. [Numes → Keys](https://numes.ai/dashboard/keys) → **Create key** → **Inference** → валюта, например USD → скопируйте один раз показанный секрет.
2. DSH → **Settings → Models → Add model provider → Custom model API**.
3. Введите:
   - Provider ID: `numes`
   - Base URL: `https://api.numes.ai/api/v1`
   - Protocol: **OpenAI Chat Completions**
   - API key: ваш inference-ключ
4. **Fetch available models** → выберите записи **`:free`** → **Update list** → сохраните.
5. В пикере выберите `numes / moonshotai/kimi-k3.1-pro:free`; отправьте `Ответь ровно одним словом: PONG`.

**Дополнительный баланс не нужен.** Нужны DSH, аккаунт Numes с подтверждённым email и inference-ключ. Ставить bundle необязательно: обе схемы (GUI и bundle) описаны выше и в [полном гайде](docs/SETUP.ru.md).

## Не ошибитесь в ID

`moonshotai/kimi-k3.1-pro` — только платный endpoint. Для бесплатных запросов берите `moonshotai/kimi-k3.1-pro:free`. `:free` не переходит на платный endpoint: если бесплатных нет — `503`, нулевое списание по текущей гарантии Numes.

При **`QUOTA` / `402`** проверьте прежде всего модель ID и выбранный маршрут, а не бросайтесь пополнять баланс. При `503` обновите список и проверьте другой текущий free endpoint.

**`429` — это не «модель умерла».** Квота общая и живая: модель есть, но её free-ёмкость сейчас занята. Поэтому прокси не прыгает на следующую модель сразу (это просто сожжёт квоту другого оффера), а ждёт ту же самую — по умолчанию 10 повторов с растущими интервалами `1s → 2s → 3s → 5s → 8s → 13s → 20s → 30s → 45s → 60s` (`NUMES_PROXY_429_BACKOFF_MS`). Подсказка `Retry-After` от платформы всегда сильнее: если она просит больше — ждём больше.

## Содержимое полного руководства

- Как запустить DSH Desktop или официальной `npx @deepseek-ai/dsh web`.
- Как создать и ограничить inference-ключ.
- Что именно нажимать в Models UI и как сохранить список бесплатных моделей.
- Как проверить модель, tool-calls и настоящую стоимость `usage.cost`.
- Когда уместен YAML, где настоящий `cordis.patch.yml`, как сохранить старые настройки и сделать откат.
- Как очистить позднее изменившийся ключ: локально сохранённый credential приоритетнее environment.
- Retry, timeout, rate limit, reasoning/token limits, privacy и логи.

**[Читать полную инструкцию установки](docs/SETUP.ru.md).**

Готовый блок конфигурации: [`configs/numes.patch.yml`](configs/numes.patch.yml). Не копируйте им ваш реальный профиль целиком, добавляйте только блок провайдера. Ключ в сетевых docs/файлах не содержится и не должен содержаться.

## Бесплатный вариант — честно

$0 не означает «безлимит, мгновенно, навсегда или приватно». Доступность free-предложений не гарантирована по времени, скорости и квоте. В ручных замерах 17 ноября 2026 года первые токены бесплатных endpoints шли ~50–85 с, позднее короткий запрос Kimi `:free` ответил `PONG` с `cost: 0` примерно за 3 секунды. Наблюдения не обещают вашего результата. Приватные данные отправляйте только после чтения [политик Numes/провайдеров](https://numes.ai/docs/privacy/provider-data-policies).

## Автоматический перебор бесплатных моделей

Если надоело руками менять модель после `503` — есть локальный прокси, который сам перебирает все `:free` модели, пока одна не ответит, и **никогда не уходит на платную**:

```powershell
node tools\numes-free-failover.mjs
```

Дальше в DSH добавьте второго провайдера на `http://127.0.0.1:8787/v1` (protocol OpenAI Chat Completions, ключ — любой плейсхолдер, настоящий ключ остаётся в прокси). Подробности: [tools/README.md](tools/README.md), готовый блок: [configs/numes-failover.patch.yml](configs/numes-failover.patch.yml).

Проверено: при недоступной первой модели запрос ушёл на следующую и вернулся с `cost: 0`.

### Проверить, какие модели отвечают

Чтобы не гадать, какая из `:free` моделей сейчас жива, есть `GET /ping` — он по одному короткому запросу на каждую модель (параллельно 4, каждая со своим сроком) и возвращает, кто ответил, а кто нет, и за сколько:

```powershell
Invoke-RestMethod http://127.0.0.1:8787/ping |
  Select-Object -ExpandProperty results |
  Select-Object model, ok, status, latencyMs | Format-Table -AutoSize
```

Замер 27 ноября 2026 по девяти моделям цепочки ответили восемь, не ответила одна dealign-зеркалка (даже при сроке 120 с). Живая, но медленная модель ответила за 75 с — поэтому срок на модель по умолчанию 60 с (`NUMES_PROXY_PING_TIMEOUT_MS`), а не 20 с. Это проверка живости, а не нагрузочный тест: четыре зонда на бесплатный ключ — скромная нагрузка, а доставленный токен ничего не стоит.

Повторная проверка 5 декабря 2026: набор бесплатных предложений сильно сократился. В каталоге 334 ID, но `:free` среди них только два — `amazon/ergo-1.0:free` и `deepseek/deepseek-v4.1-flash:free`; обе ответили примерно за 2.2 с. Восемь ноябрьских ID отваливаются примерно за секунду: шесть с `503 no provider is available`, два (`nvidia/nemotron-3-ultra-550b-a55b:free` и `dealignai/deepseek-v4.1-flash-uncensored-fp8:free`) с `404 no endpoints found`. Два прогона с интервалом девять часов дали тот же результат, и срок 600 с ничего не изменил — дело не в таймауте.

Можно сузить вопрос: `?model=z-ai/glm-5.3:free` — одна модель, `?timeout=120000` — увеличить срок, `?concurrency=4` — сколько зондов одновременно. Платная (не `:free`) модель к пути пинга не допускается ровно так же, как к чату: guard тот же, нулевой `max_price` применяется тот же. Результаты отсортированы по задержке — быстрые впереди; тот же порядок лежит в поле `suggestedChain` (его можно вставить в `NUMES_CHAIN`), но живую цепочку прокси по пингу сам не перестраивает.

## Официальные источники

[Numes keys](https://numes.ai/docs/account/api-keys) · [Free models](https://numes.ai/docs/models#free-models) · [DSH models & UI installation](https://github.com/deepseek-ai/deepseek-harness/blob/master/docs/user/guide/providers.md) · [Numes errors](https://numes.ai/docs/api-reference/errors)

Репозиторий не связан с DeepSeek и Numes. Без автоматической регистрации, CAPTCHA, массовых аккаунтов, чужих ключей и обхода лимитов. [MIT](LICENSE) · [SECURITY](SECURITY.md).
