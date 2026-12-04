// Demodaten für Shield Digital. Ausschließlich fiktive Firmen, Personen und Beträge.
// Aufruf: npm run db:seed   (löscht vorhandene Daten und baut die Demo neu auf)
import "dotenv/config";
import { db } from "@/lib/db";
import { createUserWithPassword } from "@/server/users";

export const DEMO_PASSWORD = "ShieldDemo!2026";

async function main() {
  await db.$executeRawUnsafe(`
    DO $$ DECLARE r RECORD; BEGIN
      FOR r IN (SELECT tablename FROM pg_tables WHERE schemaname = 'public' AND tablename <> '_prisma_migrations') LOOP
        EXECUTE 'TRUNCATE TABLE "' || r.tablename || '" CASCADE';
      END LOOP;
    END $$;`);

  await db.agencySettings.create({
    data: {
      id: "agency",
      name: "Shield Digital",
      legalName: "Shield Digital GmbH",
      street: "Lindenstraße 14",
      zip: "50674",
      city: "Köln",
      email: "hallo@shield-digital.example",
      phone: "+49 221 555 01 40",
      website: "https://shield-digital.example",
      bankName: "Rheinische Musterbank",
      iban: "DE02 1203 0000 0000 2020 51",
      bic: "BYLADEM1001",
      accountHolder: "Shield Digital GmbH",
      vatId: "DE123456789",
      taxNumber: "214/5901/0000",
      registerCourt: "Amtsgericht Köln",
      registerNumber: "HRB 00000",
      managingDirectors: "Katharina Brandt",
      emailFromName: "Shield Digital",
      emailFromAddress: "hallo@shield-digital.example",
      emailSignature: "Shield Digital GmbH · Lindenstraße 14 · 50674 Köln",
    },
  });

  await createUserWithPassword({ name: "Katharina Brandt", email: "inhaberin@shield-digital.example", password: DEMO_PASSWORD, role: "OWNER", title: "Inhaberin", costRateCents: 6500 });
  console.log("Demodaten angelegt.");
}

main()
  .then(() => db.$disconnect())
  .catch(async (error) => {
    console.error(error);
    await db.$disconnect();
    process.exit(1);
  });
