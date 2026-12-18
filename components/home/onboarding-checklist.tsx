"use client";

import * as React from "react";
import Link from "next/link";
import { useTranslations } from "next-intl";
import { Check, CheckCircle2, ChevronDown, ChevronRight, Circle, Sparkles, X } from "lucide-react";
import { cn } from "@/lib/utils";
import { useUiStore } from "@/lib/stores/ui";
import { Button } from "@/components/ui/button";
import type { HomeOnboarding } from "@/lib/api/hooks/home";

export interface OnboardingChecklistProps {
  onboarding: HomeOnboarding;
  onTryTemplate: () => void;
  onRequestNewProject: () => void;
}

const formatPercent = (n: number) => `${n}%`;

export function OnboardingChecklist({
  onboarding,
  onTryTemplate,
  onRequestNewProject,
}: OnboardingChecklistProps) {
  const tHome = useTranslations("Home");
  const onboardingDismissed = useUiStore((s) => s.onboardingDismissed);
  const setOnboardingDismissed = useUiStore((s) => s.setOnboardingDismissed);
  // Phones (M8): one line ("2 of 4 done ⌄") until opened; wide screens always
  // show everything (CSS only, so the server's HTML is right on both).
  const [expanded, setExpanded] = React.useState(false);
  const detailsId = React.useId();

  const steps = React.useMemo(() => [
    {
      id: "email",
      label: tHome("stepVerifyEmail"),
      completed: onboarding.emailVerified,
      action: !onboarding.emailVerified ? (
        <Link
          href="/auth/verify/verification"
          className="text-xs font-semibold text-accent hover:underline flex items-center gap-0.5"
        >
          <span>{tHome("onboarding.verify")}</span>
          <ChevronRight className="h-3 w-3" />
        </Link>
      ) : null,
    },
    {
      id: "username",
      label: tHome("stepChooseUsername"),
      completed: onboarding.usernameChosen,
      action: !onboarding.usernameChosen ? (
        <Link
          href="/settings/profile"
          className="text-xs font-semibold text-accent hover:underline flex items-center gap-0.5"
        >
          <span>{tHome("onboarding.settings")}</span>
          <ChevronRight className="h-3 w-3" />
        </Link>
      ) : null,
    },
    {
      id: "template",
      label: tHome("stepTryTemplate"),
      completed: onboarding.hasWorkspace,
      action: !onboarding.hasWorkspace ? (
        <button
          type="button"
          onClick={onTryTemplate}
          className="text-xs font-semibold text-accent hover:underline flex items-center gap-0.5 cursor-pointer"
        >
          <span>{tHome("onboarding.explore")}</span>
          <ChevronRight className="h-3 w-3" />
        </button>
      ) : null,
    },
    {
      id: "project",
      label: tHome("stepCreateProject"),
      completed: onboarding.hasProject,
      action: !onboarding.hasProject ? (
        <button
          type="button"
          onClick={onRequestNewProject}
          className="text-xs font-semibold text-accent hover:underline flex items-center gap-0.5 cursor-pointer"
        >
          <span>{tHome("onboarding.create")}</span>
          <ChevronRight className="h-3 w-3" />
        </button>
      ) : null,
    },
  ], [onboarding, tHome, onTryTemplate, onRequestNewProject]);

  const completedCount = steps.filter((s) => s.completed).length;
  const totalCount = steps.length;
  const allCompleted = completedCount === totalCount;

  if (onboarding.dismissed || onboardingDismissed || allCompleted) {
    return null;
  }

  const progressPercent = Math.round((completedCount / totalCount) * 100);

  return (
    <section
      data-testid="onboarding-checklist"
      className="w-full rounded-2xl border border-accent/20 bg-accent-soft/20 p-3 md:p-5 relative shadow-xs"
    >
      <div className={cn("flex items-start justify-between gap-4 md:mb-3", expanded && "mb-3")}>
        <div className="flex min-w-0 items-center gap-2">
          <div className="w-8 h-8 rounded-xl bg-accent text-accent-fg flex items-center justify-center shrink-0">
            <Sparkles className="h-4 w-4" strokeWidth={1.5} />
          </div>
          <div className="min-w-0">
            <h2 className="text-sm sm:text-base font-bold text-fg">
              {tHome("onboardingTitle")}
            </h2>
            <p className={cn("text-xs text-muted", !expanded && "max-md:hidden")}>
              {tHome("onboardingSubtitle")}
            </p>
            {/* Phones: the progress as a toggle that opens the list. */}
            <button
              type="button"
              data-testid="onboarding-toggle"
              aria-expanded={expanded}
              aria-controls={detailsId}
              onClick={() => setExpanded((v) => !v)}
              className="md:hidden -ms-1 mt-0.5 inline-flex min-h-8 items-center gap-1 rounded-md px-1 text-xs font-medium text-accent hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring cursor-pointer"
            >
              <span>{tHome("completedOf", { completed: completedCount, total: totalCount })}</span>
              <ChevronDown
                className={cn("h-3.5 w-3.5 transition-transform", expanded && "rotate-180")}
                strokeWidth={1.5}
                aria-hidden="true"
              />
            </button>
          </div>
        </div>

        <Button
          type="button"
          variant="ghost"
          size="icon"
          aria-label={tHome("dismiss")}
          onClick={() => {
            setOnboardingDismissed(true);
            // Step 9.2: saved on the account, so other devices hide it too (best effort).
            void fetch("/api/v1/me/preferences", {
              method: "PATCH",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify({ onboardingDismissed: true }),
            }).catch(() => undefined);
          }}
          className="h-7 w-7 text-subtle hover:text-fg -mt-1 -me-1"
        >
          <X className="h-4 w-4" strokeWidth={1.5} />
        </Button>
      </div>

      <div
        id={detailsId}
        data-testid="onboarding-details"
        className={cn(!expanded && "max-md:hidden")}
      >
      {/* Progress Bar */}
      <div className="space-y-1.5 mb-4">
        <div className="flex items-center justify-between text-xs font-medium text-muted">
          <span>{tHome("completedOf", { completed: completedCount, total: totalCount })}</span>
          <span>{formatPercent(progressPercent)}</span>
        </div>
        <div className="w-full h-1.5 rounded-full bg-surface-3 overflow-hidden">
          <div
            style={{ width: `${progressPercent}%` }}
            className="h-full bg-accent transition-all duration-300 rounded-full"
          />
        </div>
      </div>

      {/* Steps List */}
      <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
        {steps.map((step) => (
          <div
            key={step.id}
            className={cn(
              "flex items-center justify-between p-2.5 rounded-xl border transition-colors",
              step.completed
                ? "bg-surface/60 border-border/60 text-muted"
                : "bg-surface border-border text-fg shadow-xs",
            )}
          >
            <div className="flex items-center gap-2 min-w-0">
              {step.completed ? (
                <div className="w-5 h-5 rounded-full bg-success/20 text-success flex items-center justify-center shrink-0">
                  <Check className="h-3 w-3" strokeWidth={2.5} />
                </div>
              ) : (
                <Circle className="h-5 w-5 text-subtle shrink-0" strokeWidth={1.5} />
              )}
              <span
                className={cn(
                  "text-xs font-medium truncate",
                  step.completed && "line-through text-subtle",
                )}
              >
                {step.label}
              </span>
            </div>

            {step.action && <div className="shrink-0 ms-2">{step.action}</div>}
          </div>
        ))}
      </div>
      </div>
    </section>
  );
}

export default OnboardingChecklist;
