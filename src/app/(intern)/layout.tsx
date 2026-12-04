import type { ReactNode } from "react";
import { InternalShell } from "@/components/shell/internal-shell";
import { requireStaff } from "@/lib/session";

export default async function InternalLayout({ children }: { children: ReactNode }) {
  const user = await requireStaff();
  return <InternalShell user={user}>{children}</InternalShell>;
}
