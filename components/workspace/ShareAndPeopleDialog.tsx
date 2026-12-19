"use client";

import * as React from "react";
import {
  Users,
  UserPlus,
  Trash2,
  LogOut,
  RotateCcw,
  Activity,
  Crown,
  Mail,
  Check,
  Copy,
  AlertCircle,
  Globe,
  Link as LinkIcon,
  Eye,
  Clock,
  ShieldAlert,
  Lock,
  HelpCircle,
} from "lucide-react";
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogDescription,
} from "@/components/ui/dialog";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Gated } from "@/components/ui/gated";
import type { GateReason } from "@/lib/entitlements/shared";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { Avatar, AvatarFallback, AvatarImage } from "@/components/ui/avatar";
import { Badge } from "@/components/ui/badge";
import { Spinner } from "@/components/ui/spinner";
import { Switch } from "@/components/ui/switch";
import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from "@/components/ui/tooltip";
import { toast } from "sonner";
import { useFormatter, useTranslations } from "next-intl";
import {
  getApiErrorCode,
  getApiErrorMessage,
  LocalizedError,
  readApiError,
} from "@/lib/api/error-message";
import { cn } from "@/lib/utils";

const ROLE_RANK: Record<string, number> = {
  VIEWER: 1,
  COMMENTER: 2,
  EDITOR: 3,
  ADMIN: 4,
};

const ALL_ROLES = ["VIEWER", "COMMENTER", "EDITOR", "ADMIN"] as const;

const formatCreditsCap = (used?: number, cap?: number | null) =>
  `${used ?? 0} / ${cap === null || cap === undefined ? "∞ cr" : `${cap} cr`}`;

const formatCreditsCapShort = (used?: number, cap?: number | null) =>
  `${used ?? 0} / ${cap === null || cap === undefined ? "∞" : cap} cr`;

const formatTokenPrefix = (prefix: string) => `/s/${prefix}…`;
const formatPromptQuote = (prompt: string, maxLen = 100) => {
  const truncated = prompt.length > maxLen ? `${prompt.slice(0, maxLen)}…` : prompt;
  return `"${truncated}"`;
};

interface MemberItem {
  id: string;
  userId: string;
  name: string;
  email: string;
  username: string | null;
  image: string | null;
  avatarUrl: string | null;
  role: string;
  inherited?: boolean;
  source?: "WORKSPACE" | "PROJECT" | "BOTH";
  inheritedRole?: string | null;
  canComment?: boolean | null;
  canAsk?: boolean | null;
  inheritedCanComment?: boolean;
  inheritedCanAsk?: boolean;
  effectiveCanComment?: boolean;
  effectiveCanAsk?: boolean;
  suspendedAt?: string | null;
  suspendedReason?: string | null;
  monthlyCreditCap?: number | null;
  monthlyCreditsUsed?: number;
  keepActive?: boolean;
}

interface IncomingTransfer {
  id: string;
  workspaceId: string | null;
  projectId: string | null;
  fromUser?: { id: string; name: string | null } | null;
}

interface OutgoingTransfer {
  id: string;
  toUser?: { id: string; name: string | null } | null;
}

type TransferFit =
  | { ok: true; limit: number; collaboratorsAfter: number }
  | { ok: false; code: string; limit?: number; collaboratorsAfter?: number };

/** Maps an API error code from the transfer endpoints to translated text. */
function transferErrorText(
  t: ReturnType<typeof useTranslations>,
  code: string | undefined,
  details?: { limit?: number; collaboratorsAfter?: number }
): string {
  switch (code) {
    case "transfer_member_limit":
      return t("errors.memberLimit", {
        limit: details?.limit ?? 0,
        collaboratorsAfter: details?.collaboratorsAfter ?? 0,
      });
    case "transfer_busy":
      return t("errors.busy");
    case "transfer_already_pending":
      return t("errors.alreadyPending");
    case "transfer_expired":
      return t("errors.expired");
    case "transfer_not_pending":
      return t("errors.notPending");
    case "recipient_not_member":
      return t("errors.recipientNotMember");
    case "recipient_suspended":
      return t("errors.recipientSuspended");
    case "email_not_verified":
      return t("errors.emailNotVerified");
    default:
      return t("errors.generic");
  }
}

class TransferApiError extends Error {
  constructor(
    public code: string | undefined,
    public details?: { limit?: number; collaboratorsAfter?: number }
  ) {
    super(code ?? "error");
  }
}

async function transferFetch(url: string, init?: RequestInit) {
  const res = await fetch(url, init);
  const json = await res.json().catch(() => null);
  if (!res.ok) throw new TransferApiError(json?.error?.code, json?.error?.details);
  return json?.data ?? json;
}

interface PendingInvite {
  id: string;
  email: string;
  role: string;
  status: string;
  expiresAt: string;
  createdAt: string;
  invitedBy: {
    id: string;
    name: string | null;
    email: string;
    username: string | null;
  };
}

interface ActivityItem {
  id: string;
  action: string;
  targetType: string | null;
  targetId: string | null;
  createdAt: string;
  meta: Record<string, unknown> | null;
  actor: {
    id: string;
    name: string | null;
    username: string | null;
    image: string | null;
  };
}

interface ShareLinkItem {
  id: string;
  workspaceId: string;
  responseId: string | null;
  responsePrompt?: string | null;
  scope: "WORKSPACE" | "RESPONSE";
  view: "EDITED_IF_AVAILABLE" | "ORIGINAL";
  tokenPrefix: string;
  showAuthor: boolean;
  expiresAt: string | null;
  revokedAt: string | null;
  status: "ACTIVE" | "REVOKED" | "EXPIRED";
  viewCount: number;
  lastViewedAt: string | null;
  createdAt: string;
  createdBy?: {
    id: string;
    name: string | null;
    username: string | null;
  };
}

export interface ShareAndPeopleDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  workspaceId?: string;
  workspaceTitle?: string;
  projectId?: string;
  projectName?: string;
  currentUserId: string;
  initialTab?: "members" | "invite" | "public" | "activity";
  initialScope?: "WORKSPACE" | "RESPONSE";
  initialResponseId?: string | null;
  initialResponsePrompt?: string | null;
}

export function ShareAndPeopleDialog({
  open,
  onOpenChange,
  workspaceId,
  workspaceTitle,
  projectId,
  projectName,
  currentUserId,
  initialTab = "members",
  initialScope = "WORKSPACE",
  initialResponseId = null,
  initialResponsePrompt = null,
}: ShareAndPeopleDialogProps) {
  const isProject = Boolean(projectId && !workspaceId);
  const tMembers = useTranslations("Members");
  const tTransfer = useTranslations("Transfer");
  const tLimits = useTranslations("MemberLimits");
  const tShare = useTranslations("Share");
  const tRoot = useTranslations();
  const format = useFormatter();
  const roleLabel = (role: string) =>
    role in ROLE_RANK
      ? tMembers(`roles.${role as "VIEWER" | "COMMENTER" | "EDITOR" | "ADMIN"}`)
      : role;
  const resourceId = (isProject ? projectId : workspaceId) || "";
  const resourceTitle =
    (isProject ? projectName : workspaceTitle) ||
    (isProject ? "Project" : "Workspace");
  const resourceLabel = isProject ? tShare("resource.project") : tShare("resource.workspace");
  const baseApiPath = isProject
    ? `/api/v1/projects/${resourceId}`
    : `/api/v1/workspaces/${resourceId}`;

  const [activeTab, setActiveTab] = React.useState<
    "members" | "invite" | "public" | "activity"
  >(initialTab);

  // Members state
  const [loadingMembers, setLoadingMembers] = React.useState(false);
  const [membersError, setMembersError] = React.useState(false);
  const [owner, setOwner] = React.useState<MemberItem | null>(null);
  const [members, setMembers] = React.useState<MemberItem[]>([]);
  const [canManage, setCanManage] = React.useState(false);
  const [isOwner, setIsOwner] = React.useState(false);

  // Invite state
  const [emailOrUsername, setEmailOrUsername] = React.useState("");
  const [inviteRole, setInviteRole] = React.useState<string>("EDITOR");
  const [sendingInvite, setSendingInvite] = React.useState(false);
  const [pendingInvites, setPendingInvites] = React.useState<PendingInvite[]>([]);
  const [loadingInvites, setLoadingInvites] = React.useState(false);

  // F4.4: from the members list, counted on the server with the owner's plan
  // (the same count as the invite check). Unknown = allowed; the server re-checks.
  // Step 8.1: the limit counts distinct people across all the owner's
  // workspaces and projects; someone in `seatHolders` (owner only) already
  // holds a seat, so they can still be invited when every seat is used.
  const [inviteCapacity, setInviteCapacity] = React.useState<{
    limit: number;
    used: number;
    inGrace: boolean;
    seatHolders?: string[];
  } | null>(null);
  const inviteeHoldsSeat = React.useMemo(() => {
    const handle = emailOrUsername.trim().replace(/^@/, "").toLowerCase();
    return Boolean(handle && inviteCapacity?.seatHolders?.includes(handle));
  }, [emailOrUsername, inviteCapacity]);
  const isMemberLimitReached = Boolean(
    inviteCapacity &&
      (inviteCapacity.inGrace ||
        (inviteCapacity.used >= inviteCapacity.limit && !inviteeHoldsSeat))
  );
  const inviteGateReason: GateReason | null =
    inviteCapacity && isMemberLimitReached
      ? { code: "member_limit", limit: inviteCapacity.limit }
      : null;

  // Public Share Links state (Step 7.6)
  const [shareLinks, setShareLinks] = React.useState<ShareLinkItem[]>([]);
  const [loadingShares, setLoadingShares] = React.useState(false);
  const [shareScope, setShareScope] = React.useState<"WORKSPACE" | "RESPONSE">(
    initialScope
  );
  const [shareResponseId, setShareResponseId] = React.useState<string | null>(
    initialResponseId
  );
  const [shareView, setShareView] = React.useState<
    "EDITED_IF_AVAILABLE" | "ORIGINAL"
  >("EDITED_IF_AVAILABLE");
  const [shareExpiry, setShareExpiry] = React.useState<"none" | "7" | "30">(
    "none"
  );
  const [shareShowAuthor, setShareShowAuthor] = React.useState(false);
  const [creatingShare, setCreatingShare] = React.useState(false);
  const [createdShareUrl, setCreatedShareUrl] = React.useState<string | null>(
    null
  );
  const [copiedShareUrl, setCopiedShareUrl] = React.useState(false);

  // Activity state
  const [activities, setActivities] = React.useState<ActivityItem[]>([]);
  const [loadingActivity, setLoadingActivity] = React.useState(false);

  // Transfer ownership dialog
  const [transferOpen, setTransferOpen] = React.useState(false);
  const [transferTarget, setTransferTarget] = React.useState<MemberItem | null>(
    null
  );
  const [transferConfirmText, setTransferConfirmText] = React.useState("");
  const [transferring, setTransferring] = React.useState(false);
  const [previousOwnerAction, setPreviousOwnerAction] = React.useState<"STAY_ADMIN" | "LEAVE">("STAY_ADMIN");
  const [pendingTransfer, setPendingTransfer] = React.useState<IncomingTransfer | null>(null);
  const [outgoingTransfer, setOutgoingTransfer] = React.useState<OutgoingTransfer | null>(null);
  const [checkingFit, setCheckingFit] = React.useState(false);
  const [fitResult, setFitResult] = React.useState<TransferFit | null>(null);
  const [graceInfo, setGraceInfo] = React.useState<{
    inGrace: boolean;
    limit: number;
    daysRemaining: number;
  } | null>(null);

  // Copy link state
  const [copiedLink, setCopiedLink] = React.useState(false);

  // Custom collaborator credit cap being typed (replaces the select inline)
  const [customCap, setCustomCap] = React.useState<{
    userId: string;
    value: string;
  } | null>(null);

  // Sync initial tab / scope when opened
  React.useEffect(() => {
    if (open) {
      setActiveTab(initialTab);
      setShareScope(initialScope);
      setShareResponseId(initialResponseId);
      setCreatedShareUrl(null);
      setCopiedShareUrl(false);
    }
  }, [open, initialTab, initialScope, initialResponseId]);

  const fetchMembers = React.useCallback(async () => {
    if (!resourceId) return;
    setLoadingMembers(true);
    setMembersError(false);
    try {
      const res = await fetch(`${baseApiPath}/members`);
      if (!res.ok) {
        // Don't fall back to an empty, read-only dialog: that hides the
        // invite form and looks like "no one can be invited".
        setMembersError(true);
      } else {
        const json = await res.json();
        const data = json?.data ?? json;
        setOwner(data?.owner ?? null);
        setMembers(Array.isArray(data?.members) ? data.members : []);
        setCanManage(Boolean(data?.canManage));
        setIsOwner(Boolean(data?.isOwner));
        setGraceInfo(data?.grace ?? null);
        setOutgoingTransfer(data?.outgoingTransfer ?? null);
        setInviteCapacity(data?.inviteCapacity ?? null);
      }
    } catch {
      setMembersError(true);
    } finally {
      setLoadingMembers(false);
    }
  }, [resourceId, baseApiPath]);

  const fetchInvites = React.useCallback(async () => {
    if (!resourceId) return;
    setLoadingInvites(true);
    try {
      const res = await fetch(`${baseApiPath}/invitations`);
      if (res.ok) {
        const json = await res.json();
        const data = json?.data ?? json;
        setPendingInvites(Array.isArray(data) ? data : []);
      }
    } catch {
      // Ignore if user does not have manage_members permission
    } finally {
      setLoadingInvites(false);
    }
  }, [resourceId, baseApiPath]);

  const fetchShares = React.useCallback(async () => {
    if (!resourceId || isProject) return;
    setLoadingShares(true);
    try {
      const res = await fetch(`/api/v1/workspaces/${resourceId}/shares`);
      if (res.ok) {
        const json = await res.json();
        const data = json?.data ?? json;
        setShareLinks(Array.isArray(data) ? data : []);
      }
    } catch {
      // Ignore if user does not have workspace.share permission
    } finally {
      setLoadingShares(false);
    }
  }, [resourceId, isProject]);

  const fetchActivity = React.useCallback(async () => {
    if (!resourceId) return;
    setLoadingActivity(true);
    try {
      const res = await fetch(`${baseApiPath}/activity?limit=30`);
      if (res.ok) {
        const json = await res.json();
        const data = json?.data ?? json;
        setActivities(Array.isArray(data?.items) ? data.items : []);
      }
    } catch {
      toast.error(tShare("toasts.activityLoadFailed"));
    } finally {
      setLoadingActivity(false);
    }
  }, [resourceId, baseApiPath]);

  React.useEffect(() => {
    if (open && resourceId) {
      fetchMembers();
      fetchInvites();
      fetchShares();
      fetchActivity();
    }
  }, [open, resourceId, fetchMembers, fetchInvites, fetchShares, fetchActivity]);

  const handleSendInvite = async (e: React.FormEvent) => {
    e.preventDefault();
    const input = emailOrUsername.trim();
    if (!input || sendingInvite || isMemberLimitReached) return;

    setSendingInvite(true);
    try {
      const res = await fetch(`${baseApiPath}/invitations`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ emailOrUsername: input, role: inviteRole }),
      });
      const json = await res.json();
      if (!res.ok) {
        throw json?.error ?? {};
      }
      toast.success(tShare("toasts.inviteSent"));
      setEmailOrUsername("");
      fetchInvites();
      fetchMembers();
      fetchActivity();
    } catch (err: unknown) {
      // An unknown username names the handle that was typed; the other
      // refusals (already has access, the owner, yourself) use Errors.api.
      const username = input.replace(/^@/, "");
      toast.error(
        getApiErrorCode(err) === "user_not_found"
          ? tShare("toasts.userNotFound", { username })
          : getApiErrorMessage(err, tRoot, tShare("toasts.inviteFailed"))
      );
    } finally {
      setSendingInvite(false);
    }
  };

  const handleRevokeInvite = async (inviteId: string) => {
    try {
      const res = await fetch(`${baseApiPath}/invitations/${inviteId}`, {
        method: "DELETE",
      });
      if (!res.ok) {
        throw await readApiError(res);
      }
      toast.success(tShare("invite.revoked"));
      setPendingInvites((prev) => prev.filter((i) => i.id !== inviteId));
      fetchMembers();
      fetchActivity();
    } catch (err: unknown) {
      toast.error(getApiErrorMessage(err, tRoot, tShare("toasts.revokeInviteFailed")));
    }
  };

  const handleResendInvite = async (inviteId: string) => {
    try {
      const res = await fetch(`${baseApiPath}/invitations/${inviteId}/resend`, {
        method: "POST",
      });
      if (!res.ok) {
        throw await readApiError(res);
      }
      toast.success(tShare("invite.resent"));
      fetchInvites();
      fetchActivity();
    } catch (err: unknown) {
      toast.error(getApiErrorMessage(err, tRoot, tShare("toasts.resendInviteFailed")));
    }
  };

  const handleCreateShareLink = async (e: React.FormEvent) => {
    e.preventDefault();
    if (isProject || !workspaceId || creatingShare) return;
    if (shareScope === "RESPONSE" && !shareResponseId) {
      toast.error(tShare("toasts.selectResponse"));
      return;
    }

    setCreatingShare(true);
    setCreatedShareUrl(null);
    try {
      const expiresInDays =
        shareExpiry === "7" ? 7 : shareExpiry === "30" ? 30 : null;
      const res = await fetch("/api/v1/shares", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          workspaceId,
          scope: shareScope,
          responseId: shareScope === "RESPONSE" ? shareResponseId : undefined,
          view: shareView,
          expiresInDays,
          showAuthor: shareShowAuthor,
        }),
      });
      const json = await res.json();
      if (!res.ok) {
        throw json?.error ?? {};
      }
      const data = json?.data ?? json;
      const url = data?.url as string | undefined;
      if (url) {
        setCreatedShareUrl(url);
        try {
          await navigator.clipboard.writeText(url);
          setCopiedShareUrl(true);
          setTimeout(() => setCopiedShareUrl(false), 2500);
          toast.success(tShare("toasts.linkCreatedCopied"));
        } catch {
          toast.success(tShare("toasts.linkCreated"));
        }
      }
      fetchShares();
      fetchActivity();
    } catch (err: unknown) {
      toast.error(getApiErrorMessage(err, tRoot, tShare("toasts.createLinkFailed")));
    } finally {
      setCreatingShare(false);
    }
  };

  const handleRevokeShareLink = async (shareId: string) => {
    try {
      const res = await fetch(`/api/v1/shares/${shareId}`, {
        method: "DELETE",
      });
      if (!res.ok) {
        throw await readApiError(res);
      }
      toast.success(tShare("toasts.linkRevoked"));
      fetchShares();
      fetchActivity();
    } catch (err: unknown) {
      toast.error(getApiErrorMessage(err, tRoot, tShare("toasts.revokeLinkFailed")));
    }
  };

  const handleCopyCreatedShareUrl = async () => {
    if (!createdShareUrl) return;
    try {
      await navigator.clipboard.writeText(createdShareUrl);
      setCopiedShareUrl(true);
      toast.success(tShare("linkCopied"));
      setTimeout(() => setCopiedShareUrl(false), 2000);
    } catch {
      toast.error(tShare("toasts.copyFailed"));
    }
  };

  const saveCap = async (
    targetUserId: string,
    monthlyCreditCap: number | null
  ) => {
    try {
      const res = await fetch(`${baseApiPath}/members/${targetUserId}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ monthlyCreditCap }),
      });
      if (!res.ok) {
        throw await readApiError(res);
      }
      toast.success(
        monthlyCreditCap === null
          ? tShare("toasts.capUnlimited")
          : tShare("toasts.capSet", { count: monthlyCreditCap })
      );
      fetchMembers();
      fetchActivity();
    } catch (err: unknown) {
      toast.error(getApiErrorMessage(err, tRoot, tShare("toasts.capUpdateFailed")));
    }
  };

  const handleCapSelect = (m: MemberItem, val: string) => {
    if (val === "custom") {
      setCustomCap({
        userId: m.userId,
        value:
          m.monthlyCreditCap === null ? "" : String(m.monthlyCreditCap ?? 300),
      });
      return;
    }
    void saveCap(m.userId, val === "unlimited" ? null : Number(val));
  };

  const submitCustomCap = async () => {
    if (!customCap) return;
    const trimmed = customCap.value.trim();
    let cap: number | null = null;
    if (trimmed) {
      const parsed = Number(trimmed);
      if (!Number.isInteger(parsed) || parsed < 0) {
        toast.error(tShare("toasts.capInvalid"));
        return;
      }
      cap = parsed;
    }
    await saveCap(customCap.userId, cap);
    setCustomCap(null);
  };

  const handleToggleCapability = async (
    targetUserId: string,
    capability: "canComment" | "canAsk",
    value: boolean
  ) => {
    try {
      const res = await fetch(`${baseApiPath}/members/${targetUserId}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ [capability]: value }),
      });
      if (!res.ok) {
        throw await readApiError(res);
      }
      toast.success(tMembers("capabilities.updated"));
      fetchMembers();
    } catch (err: unknown) {
      toast.error(getApiErrorMessage(err, tRoot, tMembers("capabilities.updateFailed")));
    }
  };

  const handleUpdateRole = async (targetUserId: string, newRole: string) => {
    try {
      const res = await fetch(`${baseApiPath}/members/${targetUserId}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ role: newRole }),
      });
      if (!res.ok) {
        const json = await res.json();
        if (json?.error?.code === "role_below_inherited") {
          throw new LocalizedError(tMembers("errors.belowInherited"));
        }
        throw json?.error ?? {};
      }
      toast.success(tShare("toasts.roleUpdated"));
      fetchMembers();
      fetchActivity();
    } catch (err: unknown) {
      toast.error(getApiErrorMessage(err, tRoot, tShare("toasts.roleUpdateFailed")));
    }
  };

  /** One sentence per logged action, in the person's language. */
  const describeActivity = (act: ActivityItem): string => {
    const meta = act.meta ?? {};
    const str = (v: unknown) => (typeof v === "string" ? v : "");
    const roleOf = (v: unknown) => {
      const role = str(v);
      return role && tMembers.has(`roles.${role}`) ? tMembers(`roles.${role}`) : role;
    };
    let key = act.action.replace(/\./g, "_");
    if (key === "annotation_created") key = meta.kind === "ASK" ? "annotation_ask" : "annotation_comment";
    if (key === "member_removed" && meta.selfLeave === true) key = "member_left";
    if (!tShare.has(`activity.actions.${key}`)) key = "other";
    return tShare(`activity.actions.${key}`, {
      title: str(meta.title),
      name: str(meta.name),
      email: str(meta.email),
      role: roleOf(meta.newRole ?? meta.role),
    });
  };

  const handleRemoveMember = async (targetUserId: string, isSelf = false) => {
    const confirmMsg = isSelf
      ? tShare("toasts.confirmLeave", { resource: resourceLabel })
      : tShare("toasts.confirmRemove");
    if (!window.confirm(confirmMsg)) return;

    try {
      const res = await fetch(`${baseApiPath}/members/${targetUserId}`, {
        method: "DELETE",
      });
      if (!res.ok) {
        const json = await res.json();
        if (json?.error?.code === "member_inherited") {
          throw new LocalizedError(tMembers("errors.inheritedMember"));
        }
        throw json?.error ?? {};
      }
      toast.success(
        isSelf
          ? tShare("toasts.left", { resource: resourceLabel })
          : tShare("toasts.memberRemoved")
      );
      if (isSelf) {
        onOpenChange(false);
        window.location.assign("/workspaces");
      } else {
        fetchMembers();
        fetchActivity();
      }
    } catch (err: unknown) {
      toast.error(getApiErrorMessage(err, tRoot, tShare("toasts.removeFailed")));
    }
  };

  const fetchPendingTransfer = React.useCallback(async () => {
    try {
      const data = await transferFetch("/api/v1/me/ownership-transfers?status=PENDING");
      const list: IncomingTransfer[] = data?.transfers ?? [];
      const match = list.find((tr) =>
        isProject ? tr.projectId === resourceId : tr.workspaceId === resourceId
      );
      setPendingTransfer(match ?? null);
    } catch {
      // Banner is optional; ignore.
    }
  }, [resourceId, isProject]);

  React.useEffect(() => {
    if (!open) return;
    // Async fetch; state is set after the request resolves.
    const timer = setTimeout(() => void fetchPendingTransfer(), 0);
    return () => clearTimeout(timer);
  }, [open, fetchPendingTransfer]);

  const transferErr = React.useCallback(
    (err: unknown) =>
      err instanceof TransferApiError
        ? transferErrorText(tTransfer, err.code, err.details)
        : tTransfer("errors.generic"),
    [tTransfer]
  );

  const checkFit = React.useCallback(
    async (targetUserId: string, action: "STAY_ADMIN" | "LEAVE") => {
      setCheckingFit(true);
      setFitResult(null);
      try {
        const data = await transferFetch(`${baseApiPath}/transfer-check`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ toUserId: targetUserId, previousOwnerAction: action }),
        });
        setFitResult({ ok: true, limit: data.limit, collaboratorsAfter: data.collaboratorsAfter });
      } catch (err) {
        setFitResult(
          err instanceof TransferApiError
            ? { ok: false, code: err.code ?? "", ...err.details }
            : null
        );
      } finally {
        setCheckingFit(false);
      }
    },
    [baseApiPath]
  );

  const openTransferDialog = (m: MemberItem) => {
    setTransferTarget(m);
    setTransferConfirmText("");
    setPreviousOwnerAction("STAY_ADMIN");
    setTransferOpen(true);
    void checkFit(m.userId, "STAY_ADMIN");
  };

  const handleAcceptTransfer = async (transferId: string) => {
    try {
      const data = await transferFetch(`/api/v1/ownership-transfers/${transferId}/accept`, {
        method: "POST",
      });
      toast.success(
        data?.detachedFromProject ? tTransfer("errors.movedOutOfProject") : tTransfer("accepted")
      );
      fetchMembers();
      fetchPendingTransfer();
      fetchActivity();
    } catch (err: unknown) {
      toast.error(transferErr(err));
      fetchPendingTransfer();
    }
  };

  const handleDeclineTransfer = async (transferId: string) => {
    try {
      await transferFetch(`/api/v1/ownership-transfers/${transferId}/decline`, {
        method: "POST",
      });
      toast.success(tTransfer("declined"));
    } catch (err: unknown) {
      toast.error(transferErr(err));
    } finally {
      fetchPendingTransfer();
    }
  };

  const handleCancelTransfer = async (transferId: string) => {
    try {
      await transferFetch(`/api/v1/ownership-transfers/${transferId}`, { method: "DELETE" });
      toast.success(tTransfer("cancelled"));
    } catch (err: unknown) {
      toast.error(transferErr(err));
    } finally {
      fetchMembers();
    }
  };

  const handleToggleKeepActive = async (targetUserId: string, keepActive: boolean) => {
    try {
      await transferFetch(`${baseApiPath}/members/${targetUserId}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ keepActive }),
      });
      toast.success(tLimits("keepActiveUpdated"));
      fetchMembers();
    } catch {
      toast.error(tLimits("keepActiveFailed"));
    }
  };

  const handleExecuteTransfer = async () => {
    if (!transferTarget || transferring) return;
    setTransferring(true);
    try {
      await transferFetch(`${baseApiPath}/transfer-ownership`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          toUserId: transferTarget.userId,
          previousOwnerAction,
          confirm: transferConfirmText.trim(),
        }),
      });
      toast.success(tTransfer("requestSent", { name: transferTarget.name }));
      setTransferOpen(false);
      setTransferTarget(null);
      setTransferConfirmText("");
      fetchMembers();
      fetchActivity();
    } catch (err: unknown) {
      toast.error(transferErr(err));
    } finally {
      setTransferring(false);
    }
  };

  const handleCopyLink = () => {
    if (typeof window === "undefined") return;
    const url = isProject
      ? `${window.location.origin}/workspaces`
      : `${window.location.origin}/workspaces/${resourceId}`;
    navigator.clipboard.writeText(url);
    setCopiedLink(true);
    toast.success(tShare("linkCopied"));
    setTimeout(() => setCopiedLink(false), 2000);
  };

  const allMembers = React.useMemo(() => {
    const list: MemberItem[] = [];
    if (owner) list.push(owner);
    return list.concat(members);
  }, [owner, members]);

  const activeShareCount = React.useMemo(
    () => shareLinks.filter((s) => s.status === "ACTIVE").length,
    [shareLinks]
  );

  const renderInviteForm = () => (
    <form onSubmit={handleSendInvite} className="space-y-2.5">
      <Label
        htmlFor="inviteInput"
        className="text-xs font-semibold uppercase tracking-wider text-muted"
      >
        {tShare("invite.label")}
      </Label>
      <div className="flex flex-col sm:flex-row gap-2">
        <div className="relative flex-1">
          <Mail className="absolute left-3 top-2.5 h-4 w-4 text-muted" />
          <Input
            id="inviteInput"
            type="text"
            placeholder={tShare("invite.placeholder")}
            className="ps-9 h-9 bg-surface text-sm"
            value={emailOrUsername}
            onChange={(e) => setEmailOrUsername(e.target.value)}
            required
          />
        </div>
        <div className="flex gap-2">
          <Select value={inviteRole} onValueChange={setInviteRole}>
            <SelectTrigger
              className="w-32 h-9 bg-surface text-xs"
              aria-label={tShare("invite.selectRole")}
            >
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="VIEWER">{roleLabel("VIEWER")}</SelectItem>
              <SelectItem value="COMMENTER">{roleLabel("COMMENTER")}</SelectItem>
              <SelectItem value="EDITOR">{roleLabel("EDITOR")}</SelectItem>
              {isOwner && <SelectItem value="ADMIN">{roleLabel("ADMIN")}</SelectItem>}
            </SelectContent>
          </Select>
          <Gated reason={inviteGateReason}>
            <Button
              type="submit"
              size="sm"
              disabled={sendingInvite || isMemberLimitReached}
              className="h-9 px-4 gap-1.5"
            >
              {sendingInvite ? (
                <Spinner className="h-3.5 w-3.5" />
              ) : (
                <>
                  <UserPlus className="h-3.5 w-3.5" />
                  <span>{tShare("invite.button")}</span>
                </>
              )}
            </Button>
          </Gated>
        </div>
      </div>
      <p className="text-[11px] text-subtle">{tShare("invite.disclaimer")}</p>
    </form>
  );

  return (
    <>
      <Dialog open={open} onOpenChange={onOpenChange}>
        <DialogContent className="max-w-2xl max-h-[85vh] flex flex-col p-0 gap-0 overflow-hidden bg-surface border-border">
          <DialogHeader className="p-4 pb-3 sm:p-6 sm:pb-4 border-b border-border">
            <div className="flex items-center justify-between gap-3 pe-6">
              <div className="min-w-0">
                <DialogTitle className="text-lg sm:text-xl font-bold flex items-center gap-2 text-fg">
                  <Users className="h-5 w-5 text-accent shrink-0" />
                  <span className="truncate">{tShare("title", { title: resourceTitle })}</span>
                </DialogTitle>
                <DialogDescription className="text-sm text-muted mt-1">{tShare("description", { resource: resourceLabel })}</DialogDescription>
              </div>
              {!isProject && (
                <Button
                  variant="outline"
                  size="sm"
                  className="gap-1.5 shrink-0"
                  onClick={handleCopyLink}
                >
                  {copiedLink ? (
                    <Check className="h-3.5 w-3.5 text-accent" />
                  ) : (
                    <Copy className="h-3.5 w-3.5" />
                  )}
                  {/* M9: icon only on phones, so the title keeps the room. */}
                  <span className="max-sm:sr-only">{copiedLink ? tShare("copied") : tShare("copyLink")}</span>
                </Button>
              )}
            </div>
          </DialogHeader>

          <Tabs
            value={activeTab}
            onValueChange={(v) =>
              setActiveTab(v as "members" | "invite" | "public" | "activity")
            }
            className="flex-1 flex flex-col min-h-0"
          >
            {/* M9: on phones the tab row scrolls sideways instead of cutting labels. */}
            <div className="px-3 sm:px-6 border-b border-border bg-surface-2/40 overflow-x-auto overscroll-x-contain [scrollbar-width:none]">
              <TabsList className="bg-transparent p-0 gap-2 sm:gap-4 h-11 border-b-0 w-max min-w-full justify-start">
                <TabsTrigger
                  value="members"
                  className="rounded-none border-b-2 border-transparent data-[state=active]:border-accent data-[state=active]:bg-transparent data-[state=active]:shadow-none px-2 text-sm font-medium gap-1.5"
                >
                  <Users className="h-4 w-4" />
                  <span>{tShare("tabs.people", { count: allMembers.length })}</span>
                </TabsTrigger>
                {canManage && (
                  <TabsTrigger
                    value="invite"
                    className="rounded-none border-b-2 border-transparent data-[state=active]:border-accent data-[state=active]:bg-transparent data-[state=active]:shadow-none px-2 text-sm font-medium gap-1.5"
                  >
                    <UserPlus className="h-4 w-4" />
                    <span>{tShare("tabs.invitations")}</span>
                    {pendingInvites.length > 0 && (
                      <Badge
                        variant="secondary"
                        className="ms-1 text-[10px] px-1.5 py-0"
                      >
                        {pendingInvites.length}
                      </Badge>
                    )}
                  </TabsTrigger>
                )}
                {!isProject && canManage && (
                  <TabsTrigger
                    value="public"
                    className="rounded-none border-b-2 border-transparent data-[state=active]:border-accent data-[state=active]:bg-transparent data-[state=active]:shadow-none px-2 text-sm font-medium gap-1.5"
                  >
                    <Globe className="h-4 w-4" />
                    <span>{tShare("tabs.publicLink")}</span>
                    {activeShareCount > 0 && (
                      <Badge
                        variant="secondary"
                        className="ms-1 text-[10px] px-1.5 py-0"
                      >
                        {activeShareCount}
                      </Badge>
                    )}
                  </TabsTrigger>
                )}
                <TabsTrigger
                  value="activity"
                  className="rounded-none border-b-2 border-transparent data-[state=active]:border-accent data-[state=active]:bg-transparent data-[state=active]:shadow-none px-2 text-sm font-medium gap-1.5"
                >
                  <Activity className="h-4 w-4" />
                  <span>{tShare("tabs.activity")}</span>
                </TabsTrigger>
              </TabsList>
            </div>

            {/* TAB 1: PEOPLE & INLINE INVITE */}
            <TabsContent
              value="members"
              className="flex-1 overflow-y-auto p-4 sm:p-6 m-0 space-y-5"
            >
              {pendingTransfer && (
                <div className="rounded-xl border border-accent/40 bg-accent-soft p-4 flex flex-col sm:flex-row items-start sm:items-center justify-between gap-3">
                  <div className="space-y-1">
                    <div className="flex items-center gap-2 font-semibold text-sm text-fg">
                      <Crown className="h-4 w-4 text-accent" />
                      <span>{tTransfer("incomingTitle")}</span>
                    </div>
                    <p className="text-xs text-fg-muted">
                      {tTransfer("incomingBody", {
                        name: pendingTransfer.fromUser?.name || tTransfer("someone"),
                        type: isProject ? "project" : "workspace",
                      })}
                      <span className="block mt-0.5 font-medium text-fg">
                        {tTransfer("incomingPays")}
                      </span>
                    </p>
                  </div>
                  <div className="flex items-center gap-2 shrink-0">
                    <Button
                      size="sm"
                      variant="default"
                      onClick={() => handleAcceptTransfer(pendingTransfer.id)}
                    >
                      {tTransfer("accept")}
                    </Button>
                    <Button
                      size="sm"
                      variant="outline"
                      onClick={() => handleDeclineTransfer(pendingTransfer.id)}
                    >
                      {tTransfer("decline")}
                    </Button>
                  </div>
                </div>
              )}

              {isOwner && outgoingTransfer && (
                <div className="rounded-xl border border-border bg-surface-2/40 p-4 flex flex-col sm:flex-row items-start sm:items-center justify-between gap-3">
                  <div className="flex items-center gap-2 text-xs text-fg-muted">
                    <Crown className="h-4 w-4 text-accent shrink-0" />
                    <span>
                      {tTransfer("outgoingPending", {
                        name: outgoingTransfer.toUser?.name || tTransfer("someone"),
                      })}
                    </span>
                  </div>
                  <Button
                    size="sm"
                    variant="outline"
                    className="shrink-0"
                    onClick={() => handleCancelTransfer(outgoingTransfer.id)}
                  >
                    {tTransfer("cancelRequest")}
                  </Button>
                </div>
              )}

              {isOwner && graceInfo?.inGrace && (
                <div className="rounded-xl border border-warning/40 bg-warning/10 p-4 flex items-center justify-between gap-3">
                  <div className="space-y-1">
                    <div className="flex items-center gap-2 font-semibold text-sm text-warning">
                      <AlertCircle className="h-4 w-4" />
                      <span>{tLimits("graceTitle")}</span>
                    </div>
                    <p className="text-xs text-fg-muted">
                      {tLimits("graceBanner", {
                        limit: graceInfo.limit,
                        daysRemaining: graceInfo.daysRemaining,
                      })}
                    </p>
                  </div>
                </div>
              )}
              {canManage && (
                <div className="rounded-xl border border-border bg-surface-2/40 p-4">
                  {renderInviteForm()}
                </div>
              )}

              {loadingMembers ? (
                <div className="flex items-center justify-center py-12">
                  <Spinner className="h-6 w-6 text-accent" />
                </div>
              ) : membersError ? (
                <div
                  role="alert"
                  className="flex flex-col items-center gap-3 rounded-xl border border-dashed border-border py-10 text-center"
                >
                  <p className="text-sm text-fg-muted">
                    {tMembers("loadFailed")}
                  </p>
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    onClick={() => void fetchMembers()}
                  >
                    {tMembers("retry")}
                  </Button>
                </div>
              ) : (
                <div className="space-y-3">
                  <div className="flex items-center justify-between">
                    <h3 className="text-xs font-semibold uppercase tracking-wider text-muted">
                      {tShare("members.heading", { count: allMembers.length })}
                    </h3>
                  </div>

                  {allMembers.map((m) => {
                    const isMemberOwner = m.role === "OWNER";
                    const isSelf = m.userId === currentUserId;
                    const canEditThisMember =
                      canManage &&
                      !isMemberOwner &&
                      (isOwner || m.role !== "ADMIN");

                    return (
                      <div
                        key={m.id}
                        className="p-3 sm:p-3.5 rounded-xl border border-border bg-surface hover:bg-surface-2/40 transition-colors space-y-2.5"
                      >
                        <div className="flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between sm:gap-3">
                          <div className="flex items-center gap-3 min-w-0">
                            <Avatar className="h-9 w-9 rounded-xl border border-border shrink-0">
                              {m.avatarUrl ? (
                                <AvatarImage
                                  src={m.avatarUrl}
                                  alt={m.name || tShare("members.owner")}
                                />
                              ) : null}
                              <AvatarFallback className="bg-surface-2 text-xs font-semibold">
                                {m.name?.charAt(0) || "U"}
                              </AvatarFallback>
                            </Avatar>
                            <div className="min-w-0">
                              <div className="flex items-center gap-1.5 flex-wrap">
                                <span className="font-semibold text-sm text-fg truncate">
                                  {m.name}
                                </span>
                                {isSelf && (
                                  <Badge
                                    variant="secondary"
                                    className="text-[10px] px-1.5 py-0"
                                  >
                                    {tShare("members.you")}
                                  </Badge>
                                )}
                                {isMemberOwner && (
                                  <span className="inline-flex items-center gap-1 text-[11px] font-medium text-accent bg-accent-soft px-1.5 py-0.5 rounded-md">
                                    <Crown className="h-3 w-3" /> {tShare("members.owner")}
                                  </span>
                                )}
                                {(m.inherited || m.inheritedRole) && (
                                  <Badge
                                    variant="outline"
                                    className="text-[10px] px-1.5 py-0 text-muted"
                                  >
                                    {m.inheritedRole
                                      ? tMembers("inheritedBadge", {
                                          role: roleLabel(m.inheritedRole),
                                        })
                                      : tMembers("inheritedBadgePlain")}
                                  </Badge>
                                )}
                              </div>
                              <div className="flex min-w-0 flex-col text-xs text-muted sm:flex-row sm:items-center sm:gap-2">
                                {m.username && <span className="truncate">@{m.username}</span>}
                                <span className="truncate">{m.email}</span>
                              </div>
                            </div>
                          </div>

                        <div className="flex flex-wrap items-center gap-2 ps-12 sm:ps-0 sm:shrink-0">
                          {!isMemberOwner &&
                            (isOwner && customCap?.userId === m.userId ? (
                              <form
                                className="flex items-center gap-1"
                                onSubmit={(e) => {
                                  e.preventDefault();
                                  void submitCustomCap();
                                }}
                              >
                                <Input
                                  type="number"
                                  min={0}
                                  step={1}
                                  inputMode="numeric"
                                  autoFocus
                                  value={customCap.value}
                                  onChange={(e) =>
                                    setCustomCap({
                                      userId: m.userId,
                                      value: e.target.value,
                                    })
                                  }
                                  placeholder={tShare("members.unlimited")}
                                  aria-label={tShare("members.unlimitedAria")}
                                  className="h-8 w-24 text-xs"
                                />
                                <Button
                                  type="submit"
                                  size="sm"
                                  className="h-8 px-2 text-xs"
                                >
                                  {tShare("members.save")}
                                </Button>
                                <Button
                                  type="button"
                                  variant="ghost"
                                  size="sm"
                                  className="h-8 px-2 text-xs"
                                  onClick={() => setCustomCap(null)}
                                >
                                  {tShare("members.cancel")}
                                </Button>
                              </form>
                            ) : isOwner && !(m.inherited && !isProject) ? (
                              <Select
                                value={
                                  m.monthlyCreditCap === null ||
                                  m.monthlyCreditCap === undefined
                                    ? "unlimited"
                                    : [100, 300, 500, 1000].includes(
                                          m.monthlyCreditCap
                                        )
                                      ? String(m.monthlyCreditCap)
                                      : "custom"
                                }
                                onValueChange={(val) => handleCapSelect(m, val)}
                              >
                                <SelectTrigger
                                  className="h-8 text-xs w-36 bg-surface"
                                  title={tShare("members.capTooltip")}
                                >
                                  <span className="truncate">
                                    {formatCreditsCap(m.monthlyCreditsUsed, m.monthlyCreditCap)}
                                  </span>
                                </SelectTrigger>
                                <SelectContent>
                                  <SelectItem value="100">{tShare("members.capOption", { credits: 100 })}</SelectItem>
                                  <SelectItem value="300">{tShare("members.capOption", { credits: 300 })}</SelectItem>
                                  <SelectItem value="500">{tShare("members.capOption", { credits: 500 })}</SelectItem>
                                  <SelectItem value="1000">{tShare("members.capOption", { credits: 1000 })}</SelectItem>
                                  <SelectItem value="unlimited">{tShare("members.unlimited")}</SelectItem>
                                  <SelectItem value="custom">{tShare("members.customCap")}</SelectItem>
                                </SelectContent>
                              </Select>
                            ) : (
                              <Badge
                                variant="outline"
                                className="text-[11px] text-muted font-mono"
                                title={
                                  m.inherited && !isProject
                                    ? tShare("members.inheritedCapTitle")
                                    : tShare("members.monthlyCapTitle")
                                }
                              >
                                {formatCreditsCapShort(m.monthlyCreditsUsed, m.monthlyCreditCap)}
                              </Badge>
                            ))}
                          {isMemberOwner ? (
                            <span className="text-xs font-semibold text-muted px-2 py-1">
                              {tShare("members.owner")}
                            </span>
                          ) : canEditThisMember ? (
                            <div className="flex flex-col items-end gap-0.5">
                              <Select
                                value={m.role}
                                onValueChange={(val) =>
                                  handleUpdateRole(m.userId, val)
                                }
                              >
                                <SelectTrigger
                                  className="h-8 text-xs w-28 bg-surface"
                                  title={
                                    m.inheritedRole
                                      ? tMembers(m.source === "PROJECT" ? "manageOnProject" : "lowerOnProject")
                                      : undefined
                                  }
                                >
                                  <SelectValue />
                                </SelectTrigger>
                                <SelectContent>
                                  {ALL_ROLES
                                    .filter(
                                      (role) =>
                                        (isOwner || role !== "ADMIN") &&
                                        ROLE_RANK[role]! >=
                                        (m.inheritedRole ? (ROLE_RANK[m.inheritedRole] ?? 1) : 1)
                                    )
                                    .map((role) => (
                                      <SelectItem key={role} value={role}>
                                        {roleLabel(role)}
                                      </SelectItem>
                                    ))}
                                </SelectContent>
                              </Select>
                              {m.inheritedRole && (
                                <span className="text-[10px] text-muted">
                                  {tMembers(m.source === "PROJECT" ? "manageOnProject" : "lowerOnProject")}
                                </span>
                              )}
                            </div>
                          ) : (
                            <div className="flex flex-col items-end gap-0.5">
                              <Badge
                                variant="outline"
                                className="text-xs uppercase"
                              >
                                {m.role}
                              </Badge>
                              {m.inheritedRole && (
                                <span className="text-[10px] text-muted">
                                  {tMembers(m.source === "PROJECT" ? "manageOnProject" : "lowerOnProject")}
                                </span>
                              )}
                            </div>
                          )}

                          {/* Member actions */}
                          {isOwner && !isMemberOwner && (
                            <Button
                              variant="ghost"
                              size="sm"
                              className="text-xs h-8 px-2 text-muted hover:text-accent"
                              title={tTransfer("buttonTitle")}
                              aria-label={tTransfer("buttonTitle")}
                              disabled={Boolean(outgoingTransfer)}
                              onClick={() => openTransferDialog(m)}
                            >
                              <Crown className="h-3.5 w-3.5" />
                            </Button>
                          )}

                          {!isMemberOwner &&
                            (canEditThisMember || isSelf) &&
                            !(!isProject && m.source === "PROJECT") && (
                            <Button
                              variant="ghost"
                              size="sm"
                              className="h-8 w-8 p-0 text-muted hover:text-danger"
                              title={isSelf ? tShare("members.leave", { resource: resourceLabel }) : tShare("members.remove")}
                              onClick={() =>
                                handleRemoveMember(m.userId, isSelf)
                              }
                            >
                              {isSelf ? (
                                <LogOut className="h-4 w-4" />
                              ) : (
                                <Trash2 className="h-4 w-4" />
                              )}
                            </Button>
                          )}
                        </div>
                      </div>

                      {!isMemberOwner && m.role !== "ADMIN" && (
                        <div className="pt-2.5 border-t border-border/50 flex items-center justify-between gap-3 text-xs">
                          {(() => {
                            // The server resolves role defaults, toggles,
                            // suspension and project inheritance.
                            const isCommentInherited = Boolean(m.inheritedCanComment);
                            const effectiveComment = Boolean(m.effectiveCanComment);
                            const isAskInherited = Boolean(m.inheritedCanAsk);
                            const effectiveAsk = Boolean(m.effectiveCanAsk);

                            return (
                              <div className="flex items-center gap-2.5 flex-wrap">
                                {isOwner && graceInfo?.inGrace && (
                                  <Tooltip>
                                    <TooltipTrigger asChild>
                                      <label
                                        className={cn(
                                          "inline-flex items-center gap-2 px-2.5 py-1.5 rounded-lg border text-xs font-medium transition-all select-none cursor-pointer",
                                          Boolean(m.keepActive)
                                            ? "border-accent/40 bg-accent-soft text-fg hover:border-accent/60"
                                            : "border-border/60 bg-surface-2/50 text-fg-muted hover:bg-surface-2 hover:text-fg"
                                        )}
                                      >
                                        <Switch
                                          size="sm"
                                          checked={Boolean(m.keepActive)}
                                          aria-label={tLimits("keepActive")}
                                          onCheckedChange={(val) => handleToggleKeepActive(m.userId, val)}
                                        />
                                        <span className="whitespace-nowrap">
                                          {tLimits("keepActive")}
                                        </span>
                                      </label>
                                    </TooltipTrigger>
                                    <TooltipContent>
                                      {tLimits("keepActiveHint")}
                                    </TooltipContent>
                                  </Tooltip>
                                )}

                                {isCommentInherited ? (
                                  <Tooltip>
                                    <TooltipTrigger asChild>
                                      <div className="inline-flex items-center gap-2 px-2.5 py-1.5 rounded-lg border border-border/40 bg-surface-2/20 text-xs text-muted cursor-not-allowed opacity-75 select-none">
                                        <Switch size="sm" checked={true} disabled />
                                        <span className="font-medium whitespace-nowrap flex items-center gap-1.5">
                                          {tMembers("capabilities.comment")}
                                          <Lock className="h-3 w-3 text-muted" />
                                        </span>
                                      </div>
                                    </TooltipTrigger>
                                    <TooltipContent>
                                      {tMembers("capabilities.inheritedLocked")}
                                    </TooltipContent>
                                  </Tooltip>
                                ) : (
                                  <label
                                    className={cn(
                                      "inline-flex items-center gap-2 px-2.5 py-1.5 rounded-lg border text-xs font-medium transition-all select-none",
                                      !canEditThisMember
                                        ? "opacity-60 cursor-not-allowed border-border/40 bg-surface-2/30 text-muted"
                                        : effectiveComment
                                        ? "border-accent/40 bg-accent-soft text-fg cursor-pointer hover:border-accent/60"
                                        : "border-border/60 bg-surface-2/50 text-fg-muted cursor-pointer hover:bg-surface-2 hover:text-fg"
                                    )}
                                  >
                                    <Switch
                                      size="sm"
                                      checked={effectiveComment}
                                      disabled={!canEditThisMember}
                                      onCheckedChange={(val) =>
                                        handleToggleCapability(m.userId, "canComment", val)
                                      }
                                    />
                                    <span className="whitespace-nowrap">
                                      {tMembers("capabilities.comment")}
                                    </span>
                                  </label>
                                )}

                                {isAskInherited ? (
                                  <Tooltip>
                                    <TooltipTrigger asChild>
                                      <div className="inline-flex items-center gap-2 px-2.5 py-1.5 rounded-lg border border-border/40 bg-surface-2/20 text-xs text-muted cursor-not-allowed opacity-75 select-none">
                                        <Switch size="sm" checked={true} disabled />
                                        <span className="font-medium whitespace-nowrap flex items-center gap-1.5">
                                          {tMembers("capabilities.ask")}
                                          <Lock className="h-3 w-3 text-muted" />
                                        </span>
                                      </div>
                                    </TooltipTrigger>
                                    <TooltipContent>
                                      {tMembers("capabilities.inheritedLocked")}
                                    </TooltipContent>
                                  </Tooltip>
                                ) : (
                                  <div
                                    className={cn(
                                      "inline-flex items-center gap-2 px-2.5 py-1.5 rounded-lg border text-xs font-medium transition-all select-none",
                                      !canEditThisMember
                                        ? "opacity-60 cursor-not-allowed border-border/40 bg-surface-2/30 text-muted"
                                        : effectiveAsk
                                        ? "border-accent/40 bg-accent-soft text-fg hover:border-accent/60"
                                        : "border-border/60 bg-surface-2/50 text-fg-muted hover:bg-surface-2 hover:text-fg"
                                    )}
                                  >
                                    <Switch
                                      size="sm"
                                      id={`ask-switch-${m.userId}`}
                                      checked={effectiveAsk}
                                      disabled={!canEditThisMember}
                                      onCheckedChange={(val) =>
                                        handleToggleCapability(m.userId, "canAsk", val)
                                      }
                                    />
                                    <label
                                      htmlFor={`ask-switch-${m.userId}`}
                                      className="whitespace-nowrap cursor-pointer select-none"
                                    >
                                      {tMembers("capabilities.ask")}
                                    </label>
                                    <Tooltip>
                                      <TooltipTrigger asChild>
                                        <span
                                          className="inline-flex items-center justify-center p-0.5 -me-0.5 rounded text-muted hover:text-fg cursor-help"
                                          aria-label={tMembers("capabilities.askHint")}
                                        >
                                          <HelpCircle className="h-3.5 w-3.5" />
                                        </span>
                                      </TooltipTrigger>
                                      <TooltipContent>
                                        {tMembers("capabilities.askHint")}
                                      </TooltipContent>
                                    </Tooltip>
                                  </div>
                                )}
                              </div>
                            );
                          })()}
                        </div>
                      )}
                    </div>
                  );
                })}
                </div>
              )}
            </TabsContent>

            {/* TAB 2: INVITATIONS */}
            {canManage && (
              <TabsContent
                value="invite"
                className="flex-1 overflow-y-auto p-4 sm:p-6 m-0 space-y-6"
              >
                <div className="rounded-xl border border-border bg-surface-2/40 p-4">
                  {renderInviteForm()}
                </div>

                <div className="space-y-3">
                  <h3 className="text-sm font-semibold text-fg flex items-center justify-between"><span>{tShare("invite.pendingHeading")}</span><span className="text-xs font-normal text-muted">{tShare("invite.pendingCount", { count: pendingInvites.length })}</span></h3>

                  {loadingInvites ? (
                    <div className="py-4 text-center">
                      <Spinner className="h-5 w-5 text-accent mx-auto" />
                    </div>
                  ) : pendingInvites.length === 0 ? (
                    <p className="text-xs text-muted py-4 text-center border border-dashed border-border rounded-xl">{tShare("invite.noPending")}</p>
                  ) : (
                    <div className="space-y-2">
                      {pendingInvites.map((inv) => (
                        <div
                          key={inv.id}
                          className="flex items-center justify-between p-3 rounded-xl border border-border bg-surface text-xs"
                        >
                          <div className="space-y-0.5 min-w-0">
                            <div className="flex items-center gap-2">
                              <span className="font-semibold text-fg font-mono truncate">
                                {inv.email}
                              </span>
                              <Badge
                                variant="outline"
                                className="text-[10px] uppercase"
                              >
                                {roleLabel(inv.role)}
                              </Badge>
                            </div>
                            <p className="text-subtle text-[11px]">
                              {tShare("invite.expires", {
                                date: format.dateTime(new Date(inv.expiresAt), { dateStyle: "medium" }),
                              })}
                            </p>
                          </div>
                          <div className="flex items-center gap-1 shrink-0">
                            <Button
                              variant="ghost"
                              size="sm"
                              className="h-7 text-xs px-2 gap-1 text-muted hover:text-accent"
                              onClick={() => handleResendInvite(inv.id)}
                            >
                              <RotateCcw className="h-3 w-3" /> {tShare("invite.resend")}
                            </Button>
                            <Button
                              variant="ghost"
                              size="sm"
                              className="h-7 text-xs px-2 text-muted hover:text-danger"
                              onClick={() => handleRevokeInvite(inv.id)}>{tShare("invite.revoke")}</Button>
                          </div>
                        </div>
                      ))}
                    </div>
                  )}
                </div>
              </TabsContent>
            )}

            {/* TAB 3: PUBLIC LINK (Step 7.6) */}
            {!isProject && canManage && (
              <TabsContent
                value="public"
                className="flex-1 overflow-y-auto p-4 sm:p-6 m-0 space-y-6"
              >
                <form
                  onSubmit={handleCreateShareLink}
                  className="rounded-xl border border-border bg-surface-2/40 p-4 space-y-4"
                >
                  <div className="flex items-center justify-between gap-2">
                    <h3 className="text-xs font-semibold uppercase tracking-wider text-muted flex items-center gap-1.5">
                      <Globe className="h-3.5 w-3.5 text-accent" />
                      <span>{tShare("public.heading")}</span>
                    </h3>
                  </div>

                  {/* Scope & View selectors */}
                  <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
                    <div className="space-y-1.5">
                      <Label className="text-xs text-muted">{tShare("public.scopeLabel")}</Label>
                      <Select
                        value={shareScope}
                        onValueChange={(v) => {
                          const next = v as "WORKSPACE" | "RESPONSE";
                          setShareScope(next);
                        }}
                      >
                        <SelectTrigger className="h-9 bg-surface text-xs">
                          <SelectValue />
                        </SelectTrigger>
                        <SelectContent>
                          <SelectItem value="WORKSPACE">
                            {tShare("public.entireWorkspace")}
                          </SelectItem>
                          {shareResponseId && (
                            <SelectItem value="RESPONSE">
                              {tShare("public.thisResponseOnly")}
                            </SelectItem>
                          )}
                        </SelectContent>
                      </Select>
                    </div>

                    <div className="space-y-1.5">
                      <Label className="text-xs text-muted">
                        {tShare("public.versionLabel")}
                      </Label>
                      <Select
                        value={shareView}
                        onValueChange={(v) =>
                          setShareView(
                            v as "EDITED_IF_AVAILABLE" | "ORIGINAL"
                          )
                        }
                      >
                        <SelectTrigger className="h-9 bg-surface text-xs">
                          <SelectValue />
                        </SelectTrigger>
                        <SelectContent>
                          <SelectItem value="EDITED_IF_AVAILABLE">
                            {tShare("public.editedIfAvailable")}
                          </SelectItem>
                          <SelectItem value="ORIGINAL">
                            {tShare("public.originalAiOutput")}
                          </SelectItem>
                        </SelectContent>
                      </Select>
                    </div>

                    <div className="space-y-1.5">
                      <Label className="text-xs text-muted">{tShare("public.expirationLabel")}</Label>
                      <Select
                        value={shareExpiry}
                        onValueChange={(v) =>
                          setShareExpiry(v as "none" | "7" | "30")
                        }
                      >
                        <SelectTrigger className="h-9 bg-surface text-xs">
                          <SelectValue />
                        </SelectTrigger>
                        <SelectContent>
                          <SelectItem value="none">{tShare("public.noExpiration")}</SelectItem>
                          <SelectItem value="7">{tShare("public.days7")}</SelectItem>
                          <SelectItem value="30">{tShare("public.days30")}</SelectItem>
                        </SelectContent>
                      </Select>
                    </div>
                  </div>

                  {shareScope === "RESPONSE" && initialResponsePrompt && (
                    <div className="rounded-lg border border-border bg-surface px-3 py-2 text-xs text-muted">
                      <span className="font-semibold text-fg">
                        {tShare("public.sharingSingleResponse")}{" "}
                      </span>
                      <span className="italic">
                        {formatPromptQuote(initialResponsePrompt)}
                      </span>
                    </div>
                  )}

                  {/* Show my name toggle */}
                  <label className="flex items-center gap-2 text-xs text-fg cursor-pointer select-none">
                    <input
                      type="checkbox"
                      checked={shareShowAuthor}
                      onChange={(e) => setShareShowAuthor(e.target.checked)}
                      className="h-4 w-4 rounded border-border text-accent focus:ring-accent"
                    />
                    <span>{tShare("public.showAuthor")}</span>
                  </label>

                  {/* Warning Banner */}
                  <div className="flex items-start gap-2 rounded-lg border border-warning/30 bg-warning/10 p-3 text-xs text-fg">
                    <ShieldAlert className="h-4 w-4 text-warning shrink-0 mt-0.5" />
                    <p>{tShare("public.warning", { scope: shareScope })}</p>
                  </div>

                  <div className="flex justify-end">
                    <Button
                      type="submit"
                      size="sm"
                      disabled={creatingShare}
                      className="gap-1.5"
                    >
                      {creatingShare ? (
                        <Spinner className="h-3.5 w-3.5" />
                      ) : (
                        <>
                          <LinkIcon className="h-3.5 w-3.5" />
                          <span>{tShare("public.createButton")}</span>
                        </>
                      )}
                    </Button>
                  </div>
                </form>

                {/* One-time Created Link Display */}
                {createdShareUrl && (
                  <div className="rounded-xl border border-accent/40 bg-accent-soft/20 p-4 space-y-2">
                    <div className="flex items-center justify-between text-xs"><span className="font-semibold text-fg">{tShare("public.createdHeading")}</span><Badge variant="secondary" className="text-[10px]">{tShare("public.readyToShare")}</Badge></div>
                    <div className="flex items-center gap-2">
                      <Input
                        readOnly
                        value={createdShareUrl}
                        className="h-9 font-mono text-xs bg-surface"
                        onFocus={(e) => e.currentTarget.select()}
                      />
                      <Button
                        type="button"
                        size="sm"
                        variant="outline"
                        onClick={handleCopyCreatedShareUrl}
                        className="h-9 shrink-0 gap-1.5"
                      >
                        {copiedShareUrl ? (
                          <Check className="h-3.5 w-3.5 text-accent" />
                        ) : (
                          <Copy className="h-3.5 w-3.5" />
                        )}
                        <span>{copiedShareUrl ? tShare("copied") : tShare("public.copy")}</span>
                      </Button>
                    </div>
                  </div>
                )}

                {/* Existing Share Links */}
                <div className="space-y-3">
                  <div className="flex items-center justify-between">
                    <h3 className="text-sm font-semibold text-fg">{tShare("public.activeHeading")}</h3><span className="text-xs text-muted">{tShare("public.activeCount", { count: activeShareCount })}</span>
                  </div>

                  {loadingShares ? (
                    <div className="py-4 text-center">
                      <Spinner className="h-5 w-5 text-accent mx-auto" />
                    </div>
                  ) : shareLinks.length === 0 ? (
                    <p className="text-xs text-muted py-6 text-center border border-dashed border-border rounded-xl">{tShare("public.noLinks")}</p>
                  ) : (
                    <div className="space-y-2">
                      {shareLinks.map((link) => (
                        <div
                          key={link.id}
                          className="flex items-center justify-between gap-3 p-3 rounded-xl border border-border bg-surface text-xs"
                        >
                          <div className="space-y-1 min-w-0">
                            <div className="flex items-center gap-2 flex-wrap">
                              <span className="font-mono font-semibold text-fg">
                                {formatTokenPrefix(link.tokenPrefix)}
                              </span>
                              <Badge
                                variant={
                                  link.status === "ACTIVE"
                                    ? "secondary"
                                    : "outline"
                                }
                                className="text-[10px] uppercase"
                              >
                                {tShare(`public.status.${link.status}`)}
                              </Badge>
                              <Badge
                                variant="outline"
                                className="text-[10px] uppercase text-muted"
                              >
                                {link.scope === "RESPONSE" ? tShare("public.singleResponseBadge") : tShare("public.workspaceBadge")}
                              </Badge>
                              <Badge
                                variant="outline"
                                className="text-[10px] text-muted"
                              >
                                {link.view === "ORIGINAL" ? tShare("public.originalBadge") : tShare("public.editedBadge")}
                              </Badge>
                            </div>
                            {link.scope === "RESPONSE" &&
                              link.responsePrompt && (
                                <p className="text-[11px] text-muted truncate max-w-md italic">
                                  {formatPromptQuote(link.responsePrompt)}
                                </p>
                              )}
                            <div className="flex items-center gap-3 text-[11px] text-subtle flex-wrap">
                              <span className="inline-flex items-center gap-1">
                                <Eye className="h-3 w-3" />
                                {tShare("public.viewsCount", { count: link.viewCount })}
                              </span>
                              {link.expiresAt ? (
                                <span className="inline-flex items-center gap-1">
                                  <Clock className="h-3 w-3" />
                                  {tShare("public.expiresOn", {
                                    date: format.dateTime(new Date(link.expiresAt), { dateStyle: "medium" }),
                                  })}
                                </span>
                              ) : (
                                <span>{tShare("public.neverExpires")}</span>
                              )}
                              {link.showAuthor && <span>{tShare("public.authorShown")}</span>}
                            </div>
                          </div>

                          {link.status === "ACTIVE" && (
                            <Button
                              type="button"
                              variant="ghost"
                              size="sm"
                              className="h-8 text-xs px-2.5 text-muted hover:text-danger shrink-0"
                              onClick={() => handleRevokeShareLink(link.id)}>{tShare("invite.revoke")}</Button>
                          )}
                        </div>
                      ))}
                    </div>
                  )}
                </div>
              </TabsContent>
            )}

            {/* TAB 4: ACTIVITY */}
            <TabsContent
              value="activity"
              className="flex-1 overflow-y-auto p-4 sm:p-6 m-0 space-y-4"
            >
              {loadingActivity ? (
                <div className="py-12 text-center">
                  <Spinner className="h-6 w-6 text-accent mx-auto" />
                </div>
              ) : activities.length === 0 ? (
                <p className="text-xs text-muted py-8 text-center border border-dashed border-border rounded-xl">{tShare("activity.empty")}</p>
              ) : (
                <div className="space-y-3">
                  {activities.map((act) => (
                    <div
                      key={act.id}
                      className="flex items-start gap-3 p-3 rounded-xl border border-border bg-surface text-xs"
                    >
                      <Avatar className="h-7 w-7 rounded-lg border border-border shrink-0 mt-0.5">
                        {act.actor.image ? (
                          <AvatarImage
                            src={act.actor.image}
                            alt={act.actor.name || tShare("activity.user")}
                          />
                        ) : null}
                        <AvatarFallback className="bg-surface-2 text-[10px] font-semibold">
                          {act.actor.name?.charAt(0) || "U"}
                        </AvatarFallback>
                      </Avatar>
                      <div className="min-w-0 flex-1 space-y-0.5">
                        <div className="flex items-center justify-between gap-2">
                          <span className="font-semibold text-fg">
                            {act.actor.name || act.actor.username || tShare("activity.collaborator")}
                          </span>
                          <span className="text-[11px] text-subtle shrink-0">
                            {format.dateTime(new Date(act.createdAt), {
                              month: "short",
                              day: "numeric",
                              hour: "2-digit",
                              minute: "2-digit",
                            })}
                          </span>
                        </div>
                        <p className="text-muted text-xs">
                          {describeActivity(act)}
                        </p>
                      </div>
                    </div>
                  ))}
                </div>
              )}
            </TabsContent>
          </Tabs>
        </DialogContent>
      </Dialog>

      {/* Transfer Ownership Modal */}
      {transferOpen && transferTarget && (
        <Dialog open={transferOpen} onOpenChange={setTransferOpen}>
          <DialogContent className="max-w-md bg-surface border-border p-6 space-y-4">
            <DialogHeader>
              <DialogTitle className="text-lg font-bold flex items-center gap-2 text-danger">
                <AlertCircle className="h-5 w-5" />
                <span>{tTransfer("dialogTitle")}</span>
              </DialogTitle>
              <DialogDescription className="text-xs text-muted">
                {tTransfer("dialogDescription", {
                  name: transferTarget.name,
                  resourceName: resourceTitle,
                })}
              </DialogDescription>
            </DialogHeader>

            <div className="space-y-3 py-2 text-xs">
              <div className="space-y-1.5">
                <label className="text-xs font-semibold text-fg">{tTransfer("yourRole")}</label>
                <Select
                  value={previousOwnerAction}
                  onValueChange={(val: "STAY_ADMIN" | "LEAVE") => {
                    setPreviousOwnerAction(val);
                    void checkFit(transferTarget.userId, val);
                  }}
                >
                  <SelectTrigger className="h-9 bg-surface text-xs" aria-label={tTransfer("yourRole")}>
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value="STAY_ADMIN">{tTransfer("stayAdmin")}</SelectItem>
                    <SelectItem value="LEAVE">{tTransfer("leave")}</SelectItem>
                  </SelectContent>
                </Select>
              </div>

              {checkingFit && (
                <div className="flex items-center gap-2 text-xs text-muted" role="status">
                  <Spinner className="h-3 w-3" />
                  <span>{tTransfer("checking")}</span>
                </div>
              )}

              {!checkingFit && fitResult?.ok && (
                <p className="text-xs text-muted">
                  {tTransfer("planFits", {
                    limit: fitResult.limit,
                    collaboratorsAfter: fitResult.collaboratorsAfter,
                  })}
                </p>
              )}

              {!checkingFit && fitResult && !fitResult.ok && (
                <div
                  className="p-2.5 rounded-lg border border-danger/40 bg-danger/10 text-xs text-danger flex items-start gap-2"
                  role="alert"
                >
                  <AlertCircle className="h-4 w-4 shrink-0 mt-0.5" />
                  <span>{transferErrorText(tTransfer, fitResult.code, fitResult)}</span>
                </div>
              )}

              <p className="text-muted">{tTransfer("confirmPrompt")}</p>
              <Input
                type="text"
                placeholder={tTransfer("confirmPlaceholder")}
                aria-label={tTransfer("confirmPrompt")}
                className="h-9 bg-surface font-mono text-xs"
                value={transferConfirmText}
                onChange={(e) => setTransferConfirmText(e.target.value)}
              />
            </div>

            <div className="flex items-center justify-end gap-2 pt-2">
              <Button
                variant="outline"
                size="sm"
                onClick={() => setTransferOpen(false)}
                disabled={transferring}
              >
                {tTransfer("cancel")}
              </Button>
              <Button
                variant="destructive"
                size="sm"
                disabled={
                  transferring ||
                  checkingFit ||
                  (fitResult !== null && !fitResult.ok) ||
                  (transferConfirmText.trim() !== "TRANSFER" &&
                    transferConfirmText.trim() !== resourceTitle.trim())
                }
                onClick={handleExecuteTransfer}
              >
                {transferring ? <Spinner className="h-4 w-4" /> : tTransfer("send")}
              </Button>
            </div>
          </DialogContent>
        </Dialog>
      )}
    </>
  );
}
