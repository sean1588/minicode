import { useTheme } from "../context/ThemeContext";

const LINKS = ["Profile", "Settings"];

export function Sidebar() {
  const { theme } = useTheme();
  return (
    <nav className={`sidebar sidebar-${theme}`}>
      {LINKS.map((link) => (
        <a key={link} href={`#${link.toLowerCase()}`}>
          {link}
        </a>
      ))}
    </nav>
  );
}
