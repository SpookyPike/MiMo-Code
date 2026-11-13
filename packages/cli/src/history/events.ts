import z from "zod"
import { BusEvent } from "@/bus/bus-event"

/** Published after the history FTS row for a part is written or removed. */
export const Event = {
  Indexed: BusEvent.define(
    "history.indexed",
    z.object({
      partID: z.string(),
      deleted: z.boolean(),
    }),
  ),
}