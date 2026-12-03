import { useAuth } from "../context/AuthContext";
import { Avatar } from "./Avatar";
import { ThemeToggle } from "./ThemeToggle";

export const Header = () => {
  const { user, signOut } = useAuth();
  return (
    <header>
      <ThemeToggle />
      {user ? <Avatar src={user.avatarUrl} alt={user.name} /> : null}
      <button onClick={signOut}>Sign out</button>
    </header>
  );
};
