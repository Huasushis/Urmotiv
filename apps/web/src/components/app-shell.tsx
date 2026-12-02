import {
  ArrowLeftRight,
  BookOpen,
  ChevronDown,
  ClipboardCheck,
  FilePenLine,
  ListChecks,
  LogOut,
  Menu,
  Settings,
  Trophy,
  UserRound,
  X
} from "lucide-react";
import { useEffect, useRef, useState } from "react";
import type { ReactNode } from "react";
import { NavLink, useLocation } from "react-router-dom";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import type { SessionResponse } from "@urmotiv/contracts";
import { avatarUrlFor, logout } from "../lib/api";
import { clearProblemDrafts } from "../lib/client-security";
import { canOpenAdmin } from "./admin-layout";
import { BrandMark } from "./brand-mark";
import {NotificationButton} from "./notification-button";

type AppShellProps = {
  session: NonNullable<SessionResponse["user"]>;
  demoEnabled: boolean;
  identity?: SessionResponse["identity"];
  children: ReactNode;
};

const contestPermissions = [
  "contest.create",
  "contest.edit.own",
  "contest.edit.all",
  "contest.delete",
  "contest.export",
  "contest.risk.read"
] as const;

const transferPermissions = [
  "problem.import",
  "problem.export.own",
  "problem.export.all"
] as const;

const baseNavItems = [
  { to: "/problems", label: "题目", icon: BookOpen },
  { to: "/submissions", label: "我的投稿", icon: FilePenLine },
  { to: "/reviews", label: "待审", icon: ClipboardCheck },
  { to: "/leaderboard", label: "榜单", icon: Trophy }
];

function buildNavItems(session: NonNullable<SessionResponse["user"]>) {
  const items = [...baseNavItems];
  if (contestPermissions.some((name) => session.permissions.includes(name))) {
    items.push({ to: "/contests", label: "组题", icon: ListChecks });
  }
  if (transferPermissions.some((name) => session.permissions.includes(name))) {
    items.push({ to: "/transfer", label: "导入导出", icon: ArrowLeftRight });
  }
  return { items, showManagement: canOpenAdmin(session) };
}

function HeaderAvatar({ user }: { user: NonNullable<SessionResponse["user"]> }) {
  const [broken, setBroken] = useState(false);
  useEffect(() => {
    setBroken(false);
  }, [user.id]);
  if (!broken) {
    return (
      <img
        className="header-avatar"
        src={avatarUrlFor(user.id)}
        alt=""
        onError={() => setBroken(true)}
      />
    );
  }
  const trimmed = user.nickname.trim();
  const initial = trimmed ? Array.from(trimmed)[0]! : "?";
  return (
    <span className="header-avatar header-avatar-initial" aria-hidden="true">
      {initial}
    </span>
  );
}

export function AppShell({ session, identity, demoEnabled, children }: AppShellProps) {
  const { items: navItems, showManagement } = buildNavItems(session);
  const [mobileNavigationOpen, setMobileNavigationOpen] = useState(false);
  const menuRef=useRef<HTMLDetailsElement>(null);
  const location=useLocation();
  useEffect(()=>{if(menuRef.current)menuRef.current.open=false;},[location.pathname,location.search]);
  useEffect(()=>{
    const close=(event:Event)=>{if(menuRef.current&&!menuRef.current.contains(event.target as Node))menuRef.current.open=false;};
    const escape=(event:KeyboardEvent)=>{if(event.key==="Escape"&&menuRef.current?.open){menuRef.current.open=false;menuRef.current.querySelector("summary")?.focus();}};
    const blur=()=>{if(menuRef.current)menuRef.current.open=false;};
    document.addEventListener("pointerdown",close);document.addEventListener("focusin",close);document.addEventListener("keydown",escape);window.addEventListener("blur",blur);
    return()=>{document.removeEventListener("pointerdown",close);document.removeEventListener("focusin",close);document.removeEventListener("keydown",escape);window.removeEventListener("blur",blur);};
  },[]);
  const client = useQueryClient();
  const signOut = useMutation({
    mutationFn: logout,
    onSuccess: () => {
      clearProblemDrafts();
      client.removeQueries({
        predicate: (query) => query.queryKey[0] !== "session"
      });
      client.getMutationCache().clear();
      void client.resetQueries({ queryKey: ["session"], exact: true });
    }
  });
  return (
    <div className="app-shell">
      <a className="skip-link" href="#main-content">
        跳到主要内容
      </a>
      <header className="global-header">
        <div className="global-header-inner">
          <NavLink className="brand" to="/problems" aria-label="Urmotiv 题目">
            <BrandMark />
            <span>Urmotiv</span>
          </NavLink>
          <button
            type="button"
            className="mobile-nav-toggle"
            aria-label={mobileNavigationOpen ? "关闭导航" : "打开导航"}
            aria-expanded={mobileNavigationOpen}
            onClick={() => setMobileNavigationOpen((open) => !open)}
          >
            {mobileNavigationOpen ? <X size={20} aria-hidden="true" /> : <Menu size={20} aria-hidden="true" />}
          </button>
          <nav className={`global-nav${mobileNavigationOpen ? " open" : ""}`} aria-label="主导航">
            {navItems.map(({ to, label, icon: Icon }) => (
              <NavLink
                key={to}
                to={to}
                onClick={() => setMobileNavigationOpen(false)}
                className={({ isActive }) => (isActive ? "active" : "")}
              >
                <Icon size={16} aria-hidden="true" />
                <span>{label}</span>
              </NavLink>
            ))}
            {showManagement ? (
              <NavLink
                to="/admin"
                onClick={() => setMobileNavigationOpen(false)}
                className={({ isActive }) => (isActive ? "active" : "")}
              >
                <Settings size={16} aria-hidden="true" />
                <span>管理</span>
              </NavLink>
            ) : null}
          </nav>
          {session.accountType==='human'?<NotificationButton key={session.id} userId={session.id} canConnect={!identity?.switched}/>:null}
          <details className="user-menu" ref={menuRef}>
            <summary aria-label="打开账号菜单">
              <HeaderAvatar user={session} />
              <span className="user-menu-name">{session.nickname}</span>
              <ChevronDown size={15} aria-hidden="true" />
            </summary>
            <div className="user-menu-popover">
              <div className="user-menu-identity">
                <strong>{session.nickname}</strong>
                <span>用户 #{session.id}</span>
              </div>
              <NavLink to="/profile">
                <UserRound size={16} aria-hidden="true" />
                个人资料
              </NavLink>
              {showManagement ? (
                <NavLink to="/admin">
                  <Settings size={16} aria-hidden="true" />
                  控制面板
                </NavLink>
              ) : null}
              {demoEnabled ? <NavLink to="/demo-login">切换演示账号</NavLink> : null}
              <button type="button" onClick={() => signOut.mutate()} disabled={signOut.isPending}>
                <LogOut size={16} aria-hidden="true" />
                {signOut.isPending ? "正在退出…" : "退出登录"}
              </button>
            </div>
          </details>
        </div>
      </header>
      <main id="main-content" className="main-content" tabIndex={-1}>
        {identity?.switched ? <aside className="account-switch-notice" aria-label="当前切换身份">
          <div><strong>正在以 {session.nickname} 的身份操作</strong><p>当前只拥有此账号的权限。返回管理员身份需要重新登录。</p></div>
          <button type="button" className="secondary-button" disabled={signOut.isPending} onClick={() => signOut.mutate()}>退出并重新登录</button>
        </aside> : null}
        {signOut.isError ? <p className="notice-line" role="alert">退出失败，请重试。</p> : null}
        {children}
      </main>
    </div>
  );
}
