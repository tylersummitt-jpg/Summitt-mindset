"use server";

import { currentUser } from "@clerk/nextjs/server";
import { revalidatePath } from "next/cache";

/** Ask the App Router to render the Victory Room again after a saved report. */
export async function refreshVictorySurfaces() {
  const user = await currentUser();
  if (!user) return;
  revalidatePath("/dashboard/victory-room");
  revalidatePath("/dashboard/victory-room/goals");
}
