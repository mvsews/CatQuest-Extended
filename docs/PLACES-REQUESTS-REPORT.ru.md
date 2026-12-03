# Быстрая проверка запросов местностей

Отчёт показывает места, которые игроки запрашивали за период, но для которых
в текущем `place_tracks` нет готовой дорожки. Старый флаг `available=0` не
используется как окончательный статус: если место озвучили позже, оно исчезает
из списка автоматически.

## Локальная база

```powershell
python scripts/report_missing_places.py --db backend/voice.sqlite3 --days 30 --top 50
```

Фильтр по зоне:

```powershell
python scripts/report_missing_places.py --zone "Даларан" --days 30 --top 20
```

Для автоматизации:

```powershell
python scripts/report_missing_places.py --json > missing-places.json
```

## Production

Скрипт передаёт актуальную версию отчёта через stdin на production, поэтому
его не нужно отдельно устанавливать на сервер:

```powershell
.\scripts\report_missing_places_prod.ps1 -Days 30 -Top 50
.\scripts\report_missing_places_prod.ps1 -Zone "Штормград" -Top 20
.\scripts\report_missing_places_prod.ps1 -Json > missing-places-prod.json
```

В таблице сначала идут суммарные приоритеты по зонам, затем отдельные подзоны.
Сортировка учитывает число запросов, уникальных установок и время последнего
запроса.

## Волна озвучки 2026-11-29

Перед генерацией тексты новых подзон были сверены с источниками Warcraft Wiki;
источники и редакторские оговорки сохранены в `docs/places/zones/*.json` и
публичном каталоге `docs/places/lore-catalog.ru.md`.

Через ElevenLabs v4 подготовлены 54 дорожки: Штормград — 12, Даларан — 23,
Награнд — 19. Объём — 17 870 символов, расчётная стоимость — около $1.43.
После генерации пересобраны `docs/places/voiced.json`, `CatQuest/PlaceLore.lua`
и публичный каталог; локальная проверка показала 12/12, 23/23 и 19/19 OGG.
