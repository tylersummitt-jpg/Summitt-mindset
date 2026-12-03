import { auth, currentUser } from "@clerk/nextjs/server";
import { redirect } from "next/navigation";
import { loadIdentityEditDraft } from "@/lib/load-identity-edit-draft";
import EditIdentityClient from "./edit-identity-client";

export const dynamic = "force-dynamic";

export default async function EditIdentityPage() {
  const user = await currentUser();
  if (!user) redirect("/sign-in");

  const { userId } = await auth();
  if (!userId) redirect("/sign-in");

  const draft = await loadIdentityEditDraft(userId);
  return <EditIdentityClient draft={draft} />;
}
