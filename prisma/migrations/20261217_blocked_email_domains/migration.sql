-- CreateTable
CREATE TABLE "blocked_email_domains" (
    "id" TEXT NOT NULL,
    "domain" TEXT NOT NULL,
    "reason" TEXT NOT NULL,
    "added_by_admin_id" TEXT,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "blocked_email_domains_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "blocked_email_domains_domain_key" ON "blocked_email_domains"("domain");

-- CreateIndex
CREATE INDEX "blocked_email_domains_created_at_idx" ON "blocked_email_domains"("created_at" DESC);
