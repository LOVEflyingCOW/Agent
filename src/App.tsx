import {
  lazy,
  Suspense,
  useCallback,
  useEffect,
  useRef,
  useState,
  type FormEvent,
} from "react";
import {
  AlertTriangle,
  ArrowRight,
  LoaderCircle,
  ShieldCheck,
  Sparkles,
  X,
} from "lucide-react";
import {
  defaultSettings,
  initialAgents,
  initialConversations,
  initialWorkflows,
  libraryItems,
  projects,
} from "./data";
import {
  AUTH_EXPIRED_EVENT,
  ApiClientError,
  authClient,
} from "./workspace-client";
import {
  readRememberedWorkspace,
  rememberWorkspace,
} from "./storage";
import { useDialogFocus } from "./hooks/useDialogFocus";
import type {
  AuthSessionResponse,
  LoginInput,
  RegisterInput,
  WorkspaceSnapshot,
  WorkspaceSummary,
} from "./types";

const WorkspaceApp = lazy(() =>
  import("./components/WorkspaceApp").then(({ WorkspaceApp: Component }) => ({
    default: Component,
  })),
);

type AuthMode = "login" | "register";

type AuthCredentials = {
  email: string;
  password: string;
  displayName: string;
};

function createSeedSnapshot(): WorkspaceSnapshot {
  return {
    schemaVersion: 1,
    conversations: structuredClone(initialConversations),
    activeConversationId: initialConversations[0]?.id || "",
    agents: structuredClone(initialAgents),
    workflows: structuredClone(initialWorkflows),
    projects: structuredClone(projects),
    library: structuredClone(libraryItems),
    settings: structuredClone(defaultSettings),
  };
}

function defaultWorkspaceName(displayName: string) {
  const firstName = displayName.trim().split(/\s+/)[0] || "My";
  return `${firstName}'s workspace`;
}

function chooseWorkspace(
  workspaces: WorkspaceSummary[],
  userId: string,
): WorkspaceSummary | undefined {
  const remembered = readRememberedWorkspace(userId);
  return (
    workspaces.find((workspace) => workspace.id === remembered) ||
    workspaces[0]
  );
}

function errorMessage(error: unknown) {
  if (error instanceof ApiClientError) {
    return error.requestId
      ? `${error.message} Request ${error.requestId}`
      : error.message;
  }
  return error instanceof Error
    ? error.message
    : "The request could not be completed.";
}

export default function App() {
  const [booting, setBooting] = useState(true);
  const [bootError, setBootError] = useState("");
  const [session, setSession] = useState<AuthSessionResponse | null>(null);
  const [activeWorkspaceId, setActiveWorkspaceId] = useState("");
  const [authBusy, setAuthBusy] = useState(false);
  const [authError, setAuthError] = useState("");
  const [sessionNotice, setSessionNotice] = useState("");
  const [createOpen, setCreateOpen] = useState(false);
  const [createBusy, setCreateBusy] = useState(false);
  const [createError, setCreateError] = useState("");
  const bootstrapStarted = useRef(false);

  const applySession = useCallback(async (response: AuthSessionResponse) => {
    let workspaces = response.workspaces;
    let active = chooseWorkspace(workspaces, response.user.id);

    if (!active) {
      await authClient.createWorkspace(
        defaultWorkspaceName(response.user.displayName),
        createSeedSnapshot(),
      );
      const refreshed = await authClient.listWorkspaces();
      workspaces = refreshed.workspaces;
      active = chooseWorkspace(workspaces, response.user.id);
    }

    if (!active) {
      throw new Error("The account is authenticated but has no usable workspace.");
    }

    rememberWorkspace(response.user.id, active.id);
    setSession({ ...response, workspaces });
    setActiveWorkspaceId(active.id);
    setBootError("");
    setAuthError("");
    setSessionNotice("");
  }, []);

  const restoreSession = useCallback(async () => {
    setBooting(true);
    setBootError("");
    try {
      const response = await authClient.getSession();
      await applySession(response);
    } catch (error) {
      if (error instanceof ApiClientError && error.status === 401) {
        setSession(null);
      } else {
        setBootError(errorMessage(error));
      }
    } finally {
      setBooting(false);
    }
  }, [applySession]);

  useEffect(() => {
    if (bootstrapStarted.current) return;
    bootstrapStarted.current = true;
    void restoreSession();
  }, [restoreSession]);

  useEffect(() => {
    const handleExpired = () => {
      setSession(null);
      setActiveWorkspaceId("");
      setCreateOpen(false);
      setSessionNotice("Your session expired. Sign in again to continue.");
    };
    window.addEventListener(AUTH_EXPIRED_EVENT, handleExpired);
    return () => {
      window.removeEventListener(AUTH_EXPIRED_EVENT, handleExpired);
    };
  }, []);

  const authenticate = async (
    mode: AuthMode,
    credentials: AuthCredentials,
  ) => {
    setAuthBusy(true);
    setAuthError("");
    setSessionNotice("");
    try {
      const loginInput: LoginInput = {
        email: credentials.email,
        password: credentials.password,
      };
      const registerInput: RegisterInput = {
        ...loginInput,
        displayName: credentials.displayName,
      };
      const response =
        mode === "register"
          ? await authClient.register(registerInput)
          : await authClient.login(loginInput);
      await applySession(response);
    } catch (error) {
      setAuthError(errorMessage(error));
    } finally {
      setAuthBusy(false);
    }
  };

  const logout = async () => {
    try {
      await authClient.logout();
    } catch {
      // The local shell still signs out when the server session is already gone.
    } finally {
      setSession(null);
      setActiveWorkspaceId("");
      setCreateOpen(false);
      setAuthError("");
      setSessionNotice("");
    }
  };

  const selectWorkspace = (workspaceId: string) => {
    if (!session) return;
    const workspace = session.workspaces.find((item) => item.id === workspaceId);
    if (!workspace) return;
    rememberWorkspace(session.user.id, workspace.id);
    setActiveWorkspaceId(workspace.id);
  };

  const createWorkspace = async (name: string) => {
    if (!session) return;
    setCreateBusy(true);
    setCreateError("");
    try {
      const created = await authClient.createWorkspace(name.trim(), createSeedSnapshot());
      const refreshed = await authClient.listWorkspaces();
      const workspace = refreshed.workspaces.find((item) => item.id === created.id);
      if (!workspace) {
        throw new Error("The workspace was created but its membership could not be loaded.");
      }
      rememberWorkspace(session.user.id, workspace.id);
      setSession((current) =>
        current
          ? { ...current, workspaces: refreshed.workspaces }
          : current,
      );
      setActiveWorkspaceId(workspace.id);
      setCreateOpen(false);
    } catch (error) {
      setCreateError(errorMessage(error));
    } finally {
      setCreateBusy(false);
    }
  };

  const activeWorkspace =
    session?.workspaces.find((workspace) => workspace.id === activeWorkspaceId) ||
    session?.workspaces[0];

  if (booting) {
    return <AppLoading />;
  }

  if (!session) {
    return (
      <AuthScreen
        error={bootError || authError}
        notice={sessionNotice}
        busy={authBusy}
        onAuthenticate={authenticate}
        onRetry={restoreSession}
      />
    );
  }

  if (!activeWorkspace) {
    return (
      <FatalState
        message="This account does not have a workspace that can be opened."
        onRetry={() => void restoreSession()}
      />
    );
  }

  return (
    <>
      <Suspense fallback={<AppLoading />}>
        <WorkspaceApp
          key={`${session.user.id}:${activeWorkspace.id}`}
          user={session.user}
          workspace={activeWorkspace}
          workspaces={session.workspaces}
          onSelectWorkspace={selectWorkspace}
          onCreateWorkspace={() => {
            setCreateError("");
            setCreateOpen(true);
          }}
          onLogout={() => void logout()}
        />
      </Suspense>
      {createOpen && (
        <WorkspaceCreateDialog
          busy={createBusy}
          error={createError}
          defaultName={defaultWorkspaceName(session.user.displayName)}
          onClose={() => setCreateOpen(false)}
          onCreate={(name) => void createWorkspace(name)}
        />
      )}
    </>
  );
}

function AppLoading() {
  return (
    <main className="app-state-shell">
      <div className="app-state-card" role="status" aria-live="polite">
        <div className="app-state-mark">
          <span />
          <span />
        </div>
        <LoaderCircle className="spin" size={22} />
        <div>
          <strong>Opening your agent workspace</strong>
          <p>Restoring your session and workspace access.</p>
        </div>
      </div>
    </main>
  );
}

function FatalState({
  message,
  onRetry,
}: {
  message: string;
  onRetry: () => void;
}) {
  return (
    <main className="app-state-shell">
      <div className="app-state-card app-state-card--error" role="alert">
        <AlertTriangle size={24} />
        <div>
          <strong>Workspace unavailable</strong>
          <p>{message}</p>
        </div>
        <button className="quiet-button" onClick={onRetry}>
          Try again
        </button>
      </div>
    </main>
  );
}

function AuthScreen({
  error,
  notice,
  busy,
  onAuthenticate,
  onRetry,
}: {
  error: string;
  notice: string;
  busy: boolean;
  onAuthenticate: (
    mode: AuthMode,
    credentials: AuthCredentials,
  ) => Promise<void>;
  onRetry: () => Promise<void>;
}) {
  const [mode, setMode] = useState<AuthMode>("login");
  const [displayName, setDisplayName] = useState("");
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");

  const submit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    void onAuthenticate(mode, { displayName, email, password });
  };

  return (
    <main className="auth-shell">
      <section className="auth-story" aria-label="Tandem agent workspace">
        <div className="auth-brand">
          <div className="brand-mark" aria-hidden="true">
            <span />
            <span />
          </div>
          <div>
            <strong>Tandem</strong>
            <small>Agent workspace</small>
          </div>
        </div>
        <div className="auth-story__copy">
          <span className="eyebrow">One workspace, a coordinated team</span>
          <h1>Move from an objective to reviewed work.</h1>
          <p>
            Plan with a coordinator, research with context, implement through
            repository tools, and review every result before it ships.
          </p>
          <div className="auth-capabilities">
            <span>
              <Sparkles size={15} />
              Multi-agent execution
            </span>
            <span>
              <ShieldCheck size={15} />
              Workspace-scoped access
            </span>
            <span>
              <ArrowRight size={15} />
              Durable tasks and workflows
            </span>
          </div>
        </div>
        <p className="auth-story__foot">
          Sessions use an HttpOnly cookie. Workspace data stays scoped to your
          account and membership.
        </p>
      </section>

      <section className="auth-panel">
        <div className="auth-panel__inner">
          <span className="eyebrow">
            {mode === "login" ? "Welcome back" : "Create your account"}
          </span>
          <h2>{mode === "login" ? "Sign in to Tandem" : "Start a workspace"}</h2>
          <p className="auth-panel__intro">
            {mode === "login"
              ? "Continue with the account that owns your workspace access."
              : "Your first workspace is created automatically with a starter project."}
          </p>

          <div className="auth-mode-switch" role="tablist" aria-label="Authentication mode">
            <button
              type="button"
              role="tab"
              aria-selected={mode === "login"}
              className={mode === "login" ? "active" : ""}
              onClick={() => setMode("login")}
            >
              Sign in
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={mode === "register"}
              className={mode === "register" ? "active" : ""}
              onClick={() => setMode("register")}
            >
              Create account
            </button>
          </div>

          <form className="auth-form" onSubmit={submit}>
            {mode === "register" && (
              <label>
                <span>Display name</span>
                <input
                  value={displayName}
                  onChange={(event) => setDisplayName(event.target.value)}
                  autoComplete="name"
                  minLength={2}
                  maxLength={80}
                  required
                  placeholder="Your name"
                />
              </label>
            )}
            <label>
              <span>Email</span>
              <input
                type="email"
                value={email}
                onChange={(event) => setEmail(event.target.value)}
                autoComplete="email"
                maxLength={254}
                required
                placeholder="you@example.com"
              />
            </label>
            <label>
              <span>Password</span>
              <input
                type="password"
                value={password}
                onChange={(event) => setPassword(event.target.value)}
                autoComplete={mode === "login" ? "current-password" : "new-password"}
                minLength={mode === "register" ? 12 : 1}
                maxLength={128}
                required
                placeholder={
                  mode === "register" ? "At least 12 characters" : "Your password"
                }
              />
            </label>

            {notice && (
              <div className="auth-message" role="status">
                {notice}
              </div>
            )}
            {error && (
              <div className="auth-message auth-message--error" role="alert">
                <AlertTriangle size={15} />
                <span>{error}</span>
                {error.includes("could not") && (
                  <button type="button" onClick={() => void onRetry()}>
                    Retry
                  </button>
                )}
              </div>
            )}

            <button className="auth-submit" type="submit" disabled={busy}>
              {busy ? (
                <LoaderCircle className="spin" size={17} />
              ) : (
                <ArrowRight size={17} />
              )}
              {busy
                ? "Connecting"
                : mode === "login"
                  ? "Sign in"
                  : "Create account"}
            </button>
          </form>

          <p className="auth-panel__secure">
            Protected by a server session and CSRF validation on every mutation.
          </p>
        </div>
      </section>
    </main>
  );
}

function WorkspaceCreateDialog({
  busy,
  error,
  defaultName,
  onClose,
  onCreate,
}: {
  busy: boolean;
  error: string;
  defaultName: string;
  onClose: () => void;
  onCreate: (name: string) => void;
}) {
  const [name, setName] = useState(defaultName);
  const { dialogRef, handleDialogKeyDown } = useDialogFocus<HTMLFormElement>({
    open: true,
    onClose,
    closeEnabled: !busy,
  });

  return (
    <div
      className="modal-backdrop"
      role="presentation"
      onMouseDown={() => {
        if (!busy) onClose();
      }}
    >
      <form
        ref={dialogRef}
        className="modal workspace-create-modal"
        role="dialog"
        aria-modal="true"
        aria-labelledby="workspace-create-title"
        tabIndex={-1}
        onKeyDown={handleDialogKeyDown}
        onMouseDown={(event) => event.stopPropagation()}
        onSubmit={(event) => {
          event.preventDefault();
          if (name.trim()) onCreate(name);
        }}
      >
        <header>
          <div>
            <span className="eyebrow">New workspace</span>
            <h2 id="workspace-create-title">Create a workspace</h2>
          </div>
          <button
            className="icon-button"
            type="button"
            onClick={onClose}
            disabled={busy}
            aria-label="Close workspace dialog"
          >
            <X size={18} />
          </button>
        </header>
        <label>
          <span>Workspace name</span>
          <input
            data-autofocus
            value={name}
            onChange={(event) => setName(event.target.value)}
            maxLength={120}
            required
          />
        </label>
        {error && (
          <div className="auth-message auth-message--error" role="alert">
            <AlertTriangle size={15} />
            <span>{error}</span>
          </div>
        )}
        <div className="modal-actions">
          <button
            className="quiet-button"
            type="button"
            onClick={onClose}
            disabled={busy}
          >
            Cancel
          </button>
          <button
            className="primary-button"
            type="submit"
            disabled={busy || !name.trim()}
          >
            {busy && <LoaderCircle className="spin" size={15} />}
            {busy ? "Creating" : "Create workspace"}
          </button>
        </div>
      </form>
    </div>
  );
}
