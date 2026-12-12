"use client";

import { useState, type CSSProperties } from "react";
import Link from "next/link";
import { ArrowLeftRight, FileVideo, FolderOpen, Menu, Monitor, UserRound } from "lucide-react";
import { Sidebar, SidebarContent, SidebarFooter, SidebarGroup, SidebarGroupContent, SidebarHeader, SidebarInset, SidebarMenu, SidebarMenuButton, SidebarMenuItem, SidebarProvider, SidebarTrigger, useSidebar } from "@/components/ui/sidebar";
import { ThemeToggle } from "@/components/theme-toggle";
import ClientLogo from "@/components/client-logo";
import SignOut from "@/components/sign-out";
import ContentRequestsPanel from "./content-requests-panel";
import "./admin-dashboard.css";
import "./content-requests.css";

function ContentNavigation({ view, change, busy }: { view: "requests" | "media"; change: (view: "requests" | "media") => void; busy: boolean }) {
  const { setOpenMobile } = useSidebar();
  return <SidebarMenu>{([{ id: "requests", name: "Content Requests", icon: FileVideo }, { id: "media", name: "Media Library", icon: FolderOpen }] as const).map(item => <SidebarMenuItem key={item.id}><SidebarMenuButton size="lg" disabled={busy} isActive={view === item.id} className="adm-nav-button" onClick={() => { change(item.id); setOpenMobile(false); }}><item.icon size={19}/><span>{item.name}</span></SidebarMenuButton></SidebarMenuItem>)}</SidebarMenu>;
}

export default function ContentRequestsWorkspace({ clientId, clientName, clientLogoKey, accountEmail, canSwitchClient }: {
  clientId: string; clientName: string; clientLogoKey?: string | null; accountEmail: string; canSwitchClient: boolean;
}) {
  const [view, setView] = useState<"requests" | "media">("requests");
  const [busy, setBusy] = useState(false);
  return <SidebarProvider className="adm-shell cr-shell" data-client-workspace={clientId} style={{ "--sidebar-width": "15rem" } as CSSProperties}>
    <Sidebar collapsible="offcanvas" className="adm-sidebar"><SidebarHeader className="adm-sidebar-header"><Link href="/content-requests" className="adm-brand"><ClientLogo className="adm-brand-icon" clientId={clientId} version={clientLogoKey} fallback={<Monitor size={23}/>}/><span><strong>{clientName.toUpperCase()}</strong><small>CONTENT PORTAL</small></span></Link></SidebarHeader>
      <SidebarContent className="adm-sidebar-content">
        <SidebarGroup><SidebarGroupContent><ContentNavigation view={view} change={setView} busy={busy}/></SidebarGroupContent></SidebarGroup>
        <div className="adm-sidebar-divider"/>
        <SidebarGroup><SidebarGroupContent><SidebarMenu>
          {canSwitchClient && <SidebarMenuItem><SidebarMenuButton asChild size="lg" className="adm-nav-button"><Link href="/workspaces"><ArrowLeftRight size={19}/><span>Switch client</span></Link></SidebarMenuButton></SidebarMenuItem>}
          <SidebarMenuItem><SidebarMenuButton asChild size="lg" className="adm-nav-button"><Link href="/account"><UserRound size={19}/><span>My account</span></Link></SidebarMenuButton></SidebarMenuItem>
        </SidebarMenu></SidebarGroupContent></SidebarGroup>
      </SidebarContent>
      <SidebarFooter className="adm-sidebar-footer"><div className="adm-account"><span className="adm-account-avatar">{accountEmail.slice(0, 1).toUpperCase()}</span><div><strong>Client account</strong><small>{accountEmail}</small></div><SignOut className="adm-signout"/></div></SidebarFooter>
    </Sidebar>
    <SidebarInset className="adm-inset"><div className="adm-content"><header className="adm-page-head"><div className="adm-page-heading"><div className="adm-title-row"><SidebarTrigger className="adm-menu-trigger" aria-label="Toggle menu"><Menu size={19}/></SidebarTrigger><h1>{view === "requests" ? "Content Requests" : "Media Library"}</h1></div><p>{view === "requests" ? "Upload videos, choose screens and follow your request." : "Manage the videos for this client."}</p></div><div className="adm-head-actions"><ThemeToggle/></div></header><ContentRequestsPanel view={view} onBusyChange={setBusy}/></div></SidebarInset>
  </SidebarProvider>;
}
