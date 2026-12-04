import "server-only";
import { auth } from "@/lib/auth";
import { db, type Db } from "@/lib/db";
import type { RoleKey } from "@/lib/permissions";

export interface NewUserInput {
  name: string;
  email: string;
  password: string;
  role: RoleKey;
  title?: string | null;
  contactId?: string | null;
  weeklyMinutes?: number;
  costRateCents?: number | null;
  extraPermissions?: string[];
}

/** Legt ein Benutzerkonto mit Passwort an (Einladung, Benutzerverwaltung, Demodaten). */
export async function createUserWithPassword(input: NewUserInput, client: Db = db) {
  const ctx = await auth.$context;
  const email = input.email.trim().toLowerCase();
  if (input.password.length < 10) throw new Error("Das Passwort braucht mindestens 10 Zeichen.");
  const hash = await ctx.password.hash(input.password);
  const user = await client.user.create({
    data: {
      name: input.name.trim(),
      email,
      emailVerified: true,
      role: input.role,
      title: input.title ?? null,
      contactId: input.contactId ?? null,
      weeklyMinutes: input.weeklyMinutes ?? 2400,
      costRateCents: input.costRateCents ?? null,
      extraPermissions: input.extraPermissions ?? [],
    },
  });
  await client.account.create({
    data: { userId: user.id, providerId: "credential", accountId: user.id, password: hash },
  });
  return user;
}

/** Setzt ein neues Passwort und beendet alle bestehenden Sitzungen des Benutzers. */
export async function setUserPassword(userId: string, password: string, client: Db = db): Promise<void> {
  const ctx = await auth.$context;
  if (password.length < 10) throw new Error("Das Passwort braucht mindestens 10 Zeichen.");
  const hash = await ctx.password.hash(password);
  const account = await client.account.findFirst({ where: { userId, providerId: "credential" } });
  if (account) await client.account.update({ where: { id: account.id }, data: { password: hash } });
  else await client.account.create({ data: { userId, providerId: "credential", accountId: userId, password: hash } });
  await client.session.deleteMany({ where: { userId } });
}
