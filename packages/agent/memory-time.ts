// Resolve only unambiguous calendar phrases. Approximate phrases retain their original wording.
export function calendarReference(expression: string | null, reportedAt: number) {
  if (!expression) return undefined;
  const start = new Date(reportedAt);
  const end = new Date(reportedAt);
  const phrase = expression.trim().toLowerCase();
  const relativeDay: Record<string, number> = { 前天: -2, 昨天: -1, 今天: 0, 明天: 1, 后天: 2, yesterday: -1, today: 0, tomorrow: 1 };
  if (Object.hasOwn(relativeDay, phrase)) {
    start.setDate(start.getDate() + relativeDay[phrase]);
    return start.toLocaleDateString("sv-SE");
  }
  const week = /^(上|本|这|下)(?:一|个)?(?:周|星期)([一二三四五六日天])?$/.exec(phrase);
  const month = /^(上|本|这|下)(?:个)?月$/.exec(phrase);
  if (week) {
    const offset = week[1] === "上" ? -7 : week[1] === "下" ? 7 : 0;
    start.setDate(start.getDate() - (start.getDay() + 6) % 7 + offset);
    if (week[2]) {
      start.setDate(start.getDate() + "一二三四五六日".indexOf(week[2].replace("天", "日")));
      return start.toLocaleDateString("sv-SE");
    }
    end.setTime(start.getTime());
    end.setDate(start.getDate() + 6);
  } else if (month) {
    const offset = month[1] === "上" ? -1 : month[1] === "下" ? 1 : 0;
    start.setMonth(start.getMonth() + offset, 1);
    end.setFullYear(start.getFullYear(), start.getMonth() + 1, 0);
  } else {
    return undefined;
  }
  return { from: start.toLocaleDateString("sv-SE"), through: end.toLocaleDateString("sv-SE") };
}
