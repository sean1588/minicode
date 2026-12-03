import { Header } from "./Header";
import { Sidebar } from "./Sidebar";
import { ProfilePage } from "../pages/ProfilePage";

export function Layout() {
  return (
    <div className="layout">
      <Header />
      <Sidebar />
      <main>
        <ProfilePage />
      </main>
    </div>
  );
}
