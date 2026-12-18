/**
 * MOBILE_UPGRADE.md M2: on phones (below `md`) renaming a workspace from the
 * top bar, or a project from its page, opens a dialog instead of the inline
 * field, which is only a few characters wide there. Desktop keeps the inline
 * edit (covered by app-shell.test.tsx and below).
 */
import React from "react";
import {
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { AppShell } from "@/components/layout/app-shell";
import { ProjectView } from "@/components/project/project-view";
import QueryProvider from "@/components/providers/query-provider";
import { useUiStore } from "@/lib/stores/ui";
import { PHONE_LAYOUT_QUERY, isPhoneLayout } from "@/lib/layout/phone-layout";
import type {
  AppShellUser,
  SidebarProjectItem,
  SidebarWorkspaceItem,
} from "@/components/layout/types";
import type {
  PaginatedProjectWorkspaces,
  ProjectDto,
} from "@/lib/api/hooks/projects";

jest.mock("next/navigation", () => ({
  useSearchParams: () => new URLSearchParams(),
  useRouter: () => ({ push: jest.fn(), refresh: jest.fn() }),
  usePathname: () => mockPathname,
  useParams: () => ({ id: "ws-1" }),
}));
let mockPathname = "/workspaces/ws-1";

jest.mock("better-auth/react", () => ({
  createAuthClient: () => ({ signOut: jest.fn() }),
}));
jest.mock("better-auth/client/plugins", () => ({
  inferAdditionalFields: () => ({}),
  twoFactorClient: () => ({ id: "two-factor" }),
}));
jest.mock("@/components/providers/theme-provider", () => ({
  useTheme: () => ({ theme: "light", resolvedTheme: "light", setTheme: jest.fn() }),
}));
jest.mock("next-intl", () => ({
  useTranslations: (namespace?: string) =>
    jest.requireActual("../test-utils/next-intl").createTranslator(namespace),
  useLocale: () => "en",
  useFormatter: () => jest.requireActual("../test-utils/next-intl").createFormatter(),
  useNow: () => new Date("2026-01-03T00:00:00Z"),
}));
jest.mock("sonner", () => ({
  toast: { success: jest.fn(), error: jest.fn(), info: jest.fn() },
}));
jest.mock("@/components/workspace/ShareAndPeopleDialog", () => ({
  ShareAndPeopleDialog: () => null,
}));

/** Pretends the viewport is a phone (or not) for `matchMedia`. */
function setPhone(phone: boolean) {
  window.matchMedia = jest.fn((query: string) => ({
    matches: phone && query === PHONE_LAYOUT_QUERY,
    media: query,
    onchange: null,
    addListener: jest.fn(),
    removeListener: jest.fn(),
    addEventListener: jest.fn(),
    removeEventListener: jest.fn(),
    dispatchEvent: jest.fn(),
  })) as unknown as typeof window.matchMedia;
}

const originalMatchMedia = window.matchMedia;
const originalFetch = global.fetch;

beforeAll(() => {
  if (typeof global.ResizeObserver === "undefined") {
    global.ResizeObserver = class {
      observe() {}
      unobserve() {}
      disconnect() {}
    };
  }
  if (typeof Element.prototype.scrollIntoView === "undefined") {
    Element.prototype.scrollIntoView = jest.fn();
  }
});

afterEach(() => {
  window.matchMedia = originalMatchMedia;
  global.fetch = originalFetch;
});

function jsonFetch(body: unknown = { data: {} }) {
  return jest.fn().mockResolvedValue(
    new Response(JSON.stringify(body), {
      status: 200,
      headers: { "content-type": "application/json" },
    }),
  );
}

describe("isPhoneLayout", () => {
  it("is false without matchMedia (server, old test environments)", () => {
    // jsdom has no matchMedia by default.
    window.matchMedia = undefined as unknown as typeof window.matchMedia;
    expect(isPhoneLayout()).toBe(false);
  });

  it("follows the below-md media query", () => {
    setPhone(true);
    expect(isPhoneLayout()).toBe(true);
    setPhone(false);
    expect(isPhoneLayout()).toBe(false);
  });
});

const user: AppShellUser = {
  id: "user-1",
  name: "Ada Lovelace",
  email: "ada@klecx.com",
  image: null,
  planName: "Free",
  creditBalance: 250,
};
const projects: SidebarProjectItem[] = [];
const workspaces: SidebarWorkspaceItem[] = [
  {
    id: "ws-1",
    title: "A rather long workspace title on a phone",
    ownerId: "user-1",
    projectId: null,
    updatedAt: new Date().toISOString(),
  },
];

function renderShell() {
  return render(
    <QueryProvider userId={user.id}>
      <AppShell
        user={user}
        initialSidebarCollapsed={false}
        initialProjects={projects}
        initialWorkspaces={workspaces}
      >
        <div />
      </AppShell>
    </QueryProvider>,
  );
}

describe("M2 — renaming a workspace from the top bar", () => {
  beforeEach(() => {
    mockPathname = "/workspaces/ws-1";
    sessionStorage.setItem("klecx_username_prompted", "true");
    useUiStore.getState().resetTransientUi();
  });

  const workspaceCalls = (fetchMock: jest.Mock) =>
    fetchMock.mock.calls.filter(([url]) =>
      /^\/api\/v1\/workspaces\/[^/]+$/.test(String(url)),
    );

  it("on a phone, tapping the title opens the rename dialog with the whole title selected", async () => {
    setPhone(true);
    const fetchMock = jsonFetch({ data: { id: "ws-1", title: "Renamed" } });
    global.fetch = fetchMock as unknown as typeof fetch;
    renderShell();

    const topbar = screen.getByTestId("topbar");
    fireEvent.click(
      within(topbar).getByRole("button", { name: /A rather long workspace title/ }),
    );

    // No inline field in the top bar.
    expect(
      within(topbar).queryByRole("textbox", { name: "Edit workspace title" }),
    ).not.toBeInTheDocument();

    const dialog = await screen.findByTestId("rename-workspace-dialog");
    const input = within(dialog).getByRole("textbox") as HTMLInputElement;
    expect(input).toHaveValue("A rather long workspace title on a phone");
    await waitFor(() => expect(input).toHaveFocus());
    expect(input.selectionStart).toBe(0);
    expect(input.selectionEnd).toBe(input.value.length);
    expect(input).toHaveAttribute("maxlength", "120");

    // Enter saves.
    fireEvent.change(input, { target: { value: "Renamed" } });
    fireEvent.submit(input.closest("form")!);
    await waitFor(() => expect(workspaceCalls(fetchMock)).toHaveLength(1));
    expect(workspaceCalls(fetchMock)[0][0]).toBe("/api/v1/workspaces/ws-1");
    await waitFor(() =>
      expect(screen.queryByTestId("rename-workspace-dialog")).not.toBeInTheDocument(),
    );
    expect(
      within(topbar).getByRole("button", { name: /Renamed/ }),
    ).toBeInTheDocument();
  });

  it("on a phone, Cancel closes the dialog without saving", async () => {
    setPhone(true);
    const fetchMock = jsonFetch();
    global.fetch = fetchMock as unknown as typeof fetch;
    renderShell();

    fireEvent.click(
      within(screen.getByTestId("topbar")).getByRole("button", {
        name: /A rather long workspace title/,
      }),
    );
    const dialog = await screen.findByTestId("rename-workspace-dialog");
    fireEvent.click(within(dialog).getByRole("button", { name: "Cancel" }));
    await waitFor(() =>
      expect(screen.queryByTestId("rename-workspace-dialog")).not.toBeInTheDocument(),
    );
    expect(workspaceCalls(fetchMock)).toHaveLength(0);
  });

  it("on a desktop, the title is still edited inline", () => {
    setPhone(false);
    global.fetch = jsonFetch() as unknown as typeof fetch;
    renderShell();

    const topbar = screen.getByTestId("topbar");
    fireEvent.click(
      within(topbar).getByRole("button", { name: /A rather long workspace title/ }),
    );
    expect(
      within(topbar).getByRole("textbox", { name: "Edit workspace title" }),
    ).toBeInTheDocument();
    expect(screen.queryByTestId("rename-workspace-dialog")).not.toBeInTheDocument();
  });
});

const ownerProject: ProjectDto = {
  id: "p1",
  name: "Analytical Engine",
  description: null,
  ownerId: "me",
  archivedAt: null,
  role: "OWNER",
  capabilities: ["workspace.read", "workspace.rename"],
  owner: { id: "me", name: "Ada" },
  members: [],
  _count: { workspaces: 0, members: 1 },
  createdAt: "2026-01-01T00:00:00.000Z",
  updatedAt: "2026-01-01T00:00:00.000Z",
} as unknown as ProjectDto;

function renderProject() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const empty: PaginatedProjectWorkspaces = { items: [], nextCursor: null };
  return render(
    <QueryClientProvider client={client}>
      <ProjectView project={ownerProject} initialWorkspaces={empty} currentUserId="me" />
    </QueryClientProvider>,
  );
}

describe("M2 — renaming a project from its page", () => {
  it("on a phone, the pencil opens a dialog with the name selected, and Save renames", async () => {
    setPhone(true);
    const fetchMock = jsonFetch({ data: { ...ownerProject, name: "Difference Engine" } });
    global.fetch = fetchMock as unknown as typeof fetch;
    renderProject();

    fireEvent.click(screen.getByRole("button", { name: "Rename project" }));
    const dialog = await screen.findByTestId("rename-project-dialog");
    const input = within(dialog).getByRole("textbox", {
      name: "Rename project",
    }) as HTMLInputElement;
    expect(input).toHaveValue("Analytical Engine");
    await waitFor(() => expect(input).toHaveFocus());
    expect(input.selectionEnd! - input.selectionStart!).toBe(input.value.length);

    fireEvent.change(input, { target: { value: "Difference Engine" } });
    fireEvent.click(within(dialog).getByRole("button", { name: "Save" }));
    await waitFor(() =>
      expect(
        fetchMock.mock.calls.some(
          ([url, init]) =>
            String(url) === "/api/v1/projects/p1" &&
            (init as RequestInit | undefined)?.method === "PATCH",
        ),
      ).toBe(true),
    );
    await waitFor(() =>
      expect(screen.queryByTestId("rename-project-dialog")).not.toBeInTheDocument(),
    );
  });

  it("on a desktop, the project name is still edited inline", () => {
    setPhone(false);
    global.fetch = jsonFetch() as unknown as typeof fetch;
    renderProject();

    fireEvent.click(screen.getByRole("button", { name: "Rename project" }));
    expect(screen.queryByTestId("rename-project-dialog")).not.toBeInTheDocument();
    expect(screen.getByRole("textbox", { name: "Rename project" })).toBeInTheDocument();
  });
});
