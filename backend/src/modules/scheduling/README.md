# scheduling

Домен расписания/слотов, Europe/Warsaw и версионированный `HolidayCalendar`.

- `domain/schedule.ts` — приоритет даты: явное исключение -> государственный праздник (если политика включена) -> недельное расписание; `24:00` только как конец интервала.
- `application/find-slots.ts` — полуоткрытые интервалы, сетка от местного `00:00`, полная длительность услуги, минимум до визита, горизонт до конца `today + horizon_days`, буфер только между визитами, DST-компоненты UTC (повторяющийся/несуществующий час), запрет перехода через полночь.
- `domain/slot-token.ts` — stateless HMAC-контракт ссылки на слот; реализация в `infrastructure/slot-token.ts` использует `slot`-семейство keyring. В токене нет PII; токен/времена не сохраняются.
- `application/holiday-coverage.ts` — tenant coverage `today..today+horizon`; UNKNOWN — технический отказ, не `NO_SLOTS`.

Предложенные слоты и времена визита не хранятся в PostgreSQL/логах. Реальный `CalendarPort`/адаптер и Tools/booking workflow остаются будущими этапами; ночные визиты отложены (D-077).
