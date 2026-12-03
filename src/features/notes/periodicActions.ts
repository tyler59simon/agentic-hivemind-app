// What the user does with weekly and monthly pages (OBS-2 Stage E): open this period's or a neighbouring one. The pages
// themselves are made by `periodicPages.ts`.
import type { QueryClient } from "@tanstack/react-query";
import { toast } from "../../ui/toast";
import { openPage } from "./actions";
import { placeCursor } from "./dailyActions";
import { PERIOD_NAME, periodOfPage, shiftPeriod, type Period } from "./periodic";
import { ensurePeriodic, loadPeriodicInfo } from "./periodicPages";

/** Open the page of the period holding `date`, making it from the period's template when it does not exist. A period the
 *  notebook has not turned on is said so and not opened. */
export async function openPeriod(client: QueryClient, notebook: string, period: Period, date: Date) {
  const info = await loadPeriodicInfo(notebook);
  if (!info.settings[period].enabled) {
    toast(`${PERIOD_NAME[period].title} notes are off for this notebook. Turn them on in Notebook settings.`, "warn");
    return null;
  }
  const page = await ensurePeriodic(notebook, period, date, info);
  if (page.missingTemplate) toast(`The ${period} template ${page.missingTemplate} was not found, so the page is empty.`, "warn");
  if (page.created) client.invalidateQueries({ queryKey: ["notebook-tree", notebook] });
  const ref = { notebook, path: page.path };
  openPage(ref);
  if (page.created && page.cursor !== null) placeCursor(ref, page.text, page.cursor);
  return ref;
}

export const openThisPeriod = (client: QueryClient, notebook: string, period: Period) => openPeriod(client, notebook, period, new Date());

/** Open the period before (`step` -1) or after (+1) the weekly or monthly note `path` is, from the notebook's settings. Says so
 *  when the page is not a weekly or monthly note. */
export async function stepPeriodic(client: QueryClient, notebook: string, path: string, step: number) {
  const info = await loadPeriodicInfo(notebook);
  const at = periodOfPage(info.settings, path);
  if (!at) { toast("This page is not a weekly or monthly note of its notebook.", "warn"); return null; }
  return openPeriod(client, notebook, at.period, shiftPeriod(at.period, at.start, step));
}
