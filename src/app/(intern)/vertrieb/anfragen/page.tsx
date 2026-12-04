import { redirect } from "next/navigation";
import { requirePermission } from "@/lib/session";

/** Anfragen stehen in der Pipeline; die Liste ist eine ihrer Darstellungen. */
export default async function LeadsIndex() {
  await requirePermission("sales.view");
  redirect("/vertrieb?ansicht=liste");
}
