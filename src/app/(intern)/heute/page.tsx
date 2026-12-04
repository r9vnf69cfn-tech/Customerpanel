import { requireStaff } from "@/lib/session";

export default async function TodayPage() {
  const user = await requireStaff();
  return (
    <div>
      <p className="label">Heute</p>
      <h1 className="statement mt-2 text-4xl">Guten Tag, {user.name.split(" ")[0]}.</h1>
    </div>
  );
}
