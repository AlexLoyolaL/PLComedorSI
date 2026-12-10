import { useAuth } from "./state/AuthContext";
import Login from "./pages/Login";
import Caja from "./pages/Caja";
import Cocina from "./pages/Cocina";
import Supervisor from "./pages/Supervisor";
import AdminViandasPage from "./pages/AdminViandas";
import RendicionPage from "./pages/Rendicion";
import { lazy, Suspense, useState, useEffect } from "react";
import Gabinete from "./pages/Gabinete";
import AdminRolesPage from "./pages/AdminRoles";
import AuditoriaRendicionPage from "./pages/AuditoriaRendicion";
import ListadoQRPage from "./pages/ListadoQR";
import SociosPage from "./pages/Socios";
import Cobros from "./pages/Cobros";
import CobrosRendicion from "./pages/CobrosRendicion";
import type { CenterId } from "./lib/centers";

const MapaSocios = lazy(() => import("./pages/MapaSocios"));

type Tab = "caja" | "cobros" | "cocina" | "super" | "admin" | "rendicion" | "gabinete" | "adminRoles" | "auditoria" | "listadoQR" | "socios" | "mapa";
type Theme = "light" | "dark";
const THEME_KEY = "puerto-libre.theme";

function readTheme(): Theme {
  try {
    return window.localStorage.getItem(THEME_KEY) === "dark" ? "dark" : "light";
  } catch {
    return "light";
  }
}

export default function App() {
  const { user, role, allowedCenters, loading, logout } = useAuth();
  const [tab, setTab] = useState<Tab>("caja");
  const [rendicionType, setRendicionType] = useState<"comedor" | "cuotas">("comedor");
  const [selectedCenter, setSelectedCenter] = useState<CenterId>();
  const [mapMemberDni, setMapMemberDni] = useState<string>();
  const [theme, setTheme] = useState<Theme>(readTheme);

  useEffect(() => {
    document.documentElement.dataset.theme = theme;
    try {
      window.localStorage.setItem(THEME_KEY, theme);
    } catch {
      // La selección sigue funcionando si el navegador restringe el almacenamiento.
    }
  }, [theme]);

  const themeButton = (
    <button type="button" className="button ghost theme-toggle" onClick={() => setTheme((current) => current === "dark" ? "light" : "dark")}>
      <span aria-hidden="true">{theme === "dark" ? "☀" : "☾"}</span>
      {theme === "dark" ? "Modo claro" : "Modo oscuro"}
    </button>
  );

  // Redirección inteligente al iniciar sesión
  useEffect(() => {
    if (role === "cocina") {
      setTab("cocina");
    } else if (role === "cobrador") {
      setTab("cobros");
    } else if (role === "gabinete") {
      // Si el rol es estricto de gabinete, aterriza directo acá
      setTab("gabinete");
    } else if (role === "visor" || role === "directores") {
      setTab("super"); 
    } else {
      setTab("caja");
    }
  }, [role]);

  if (loading) {
    return (
      <div style={{ display: "flex", justifyContent: "center", alignItems: "center", height: "100vh" }}>
        <h2>Cargando sistema...</h2>
      </div>
    );
  }

  if (!user) return <><div className="theme-corner">{themeButton}</div><Login /></>;

  if (role === "unauthorized") {
    return (
      <div style={{ display: "flex", flexDirection: "column", alignItems: "center", justifyContent: "center", height: "100vh", textAlign: "center", padding: 20 }}>
        <div style={{ fontSize: 64, marginBottom: 16 }}>⛔</div>
        <h1 style={{ color: "var(--danger)", marginBottom: 8 }}>Acceso Denegado</h1>
        <p style={{ color: "var(--muted)", maxWidth: 400, marginBottom: 24 }}>
          La cuenta <b>{user.email}</b> no tiene permisos asignados en Puerto Libre.
          <br /><br />
          Contactá a <b>Alex Loyola</b> para que te habilite el acceso.
        </p>
        <button className="button outline" onClick={logout}>Cerrar sesión</button>
      </div>
    );
  }

  // ==========================================
  // COMPUERTAS LÓGICAS DE ROLES (SoD ESTRICTO)
  // ==========================================
  const isRoot = role === "root";
  const isAdmin = role === "administrador";
  const isVisor = role === "visor" || role === "directores"; // Directores/Auditores
  const isAdministrativo = role === "administrativo";
  const isCocina = role === "cocina";
  const isCobrador = role === "cobrador";
  const canSeeMap = isRoot || isVisor;
  
  // NUEVO: Extraemos Gabinete en su propia variable aislada
  const isGabinete = role === "gabinete"; 

  // 1. CAJA: Root, Admin, Cajeros y Visores (Gabinete NO)
  const canSeeCaja = isRoot || isAdmin || isAdministrativo || isVisor;

  // COBROS ADMINISTRATIVOS: circuito separado de la Caja del comedor.
  const canSeeCobros = isRoot || isAdmin || isAdministrativo || isVisor || isCobrador;
  const canOperateCobros = isRoot || isAdmin || isAdministrativo || isCobrador;
  const cobrosCenter = selectedCenter && allowedCenters.includes(selectedCenter) ? selectedCenter : allowedCenters[0];
  
  // 2. COCINA: Root, Admin, Cajeros, Cocina y Visores (Gabinete NO)
  const canSeeCocina = isRoot || isAdmin || isAdministrativo || isCocina || isVisor;
  
  // 3. SUPERVISOR: Root, Admin y Visores (Gabinete NO)
  const canSeeSuper = isRoot || isAdmin || isVisor;
  
  // 4. GABINETE SOCIAL: EXCLUSIVO para Root y Gabinete
  const canSeeGabinete = isRoot || isGabinete; 
  
  // 5. ADMIN VIANDAS: Solo Root y Administradores (Gabinete NO)
  const canSeeAdminViandas = isRoot || isAdmin;
  
  // 6. RENDICIÓN: Root, Admin, Cajeros y Visores (Gabinete NO)
  const canSeeComedorRendicion = isRoot || isAdmin || isAdministrativo || isVisor;
  const showCuotasRendicion = !canSeeComedorRendicion || rendicionType === "cuotas";

  function openCuotasRendicion() {
    setRendicionType("cuotas");
    setTab("rendicion");
  }

  return (
    <div style={{ minHeight: "100%" }}>
      <div className="appbar">
        <div className="brand">
          <span
            style={{
              width: 10,
              height: 10,
              borderRadius: 999,
              background: "var(--brand)",
            }}
          />
          Puerto Libre
          <span className="app-role">
            {role?.toUpperCase()}
          </span>
        </div>

        <nav className="app-nav" aria-label="Secciones">
        {canSeeCaja && (
          <button className={`tab ${tab === "caja" ? "active" : ""}`} onClick={() => setTab("caja")}>
            Caja
          </button>
        )}

        {canSeeCocina && (
          <button className={`tab ${tab === "cocina" ? "active" : ""}`} onClick={() => setTab("cocina")}>
            Cocina
          </button>
        )}

        {canSeeSuper && (
          <button className={`tab ${tab === "super" ? "active" : ""}`} onClick={() => setTab("super")}>
            Supervisor
          </button>
        )}
        
        {canSeeGabinete && (
          <button className={`tab ${tab === "gabinete" ? "active" : ""}`} onClick={() => setTab("gabinete")}>
            Gabinete Social
          </button>
        )}

        {canSeeAdminViandas && (
          <button className={`tab ${tab === "admin" ? "active" : ""}`} onClick={() => setTab("admin")}>
            Admin Viandas
          </button>
        )}

        {(canSeeComedorRendicion || canSeeCobros) && (
          <button className={`tab ${tab === "rendicion" ? "active" : ""}`} onClick={() => setTab("rendicion")}>
            Rendiciones
          </button>
        )}
        {(isRoot || isAdmin || isVisor) && (
          <button className={`tab ${tab === "auditoria" ? "active" : ""}`} onClick={() => setTab("auditoria")}>
            📊 Auditoría
          </button>
        )}

        {/* NUEVO: Compuerta exclusiva para ROOT (God Mode) */}
        {isRoot && (
          <button className={`tab ${tab === "adminRoles" ? "active" : ""}`} onClick={() => setTab("adminRoles")}>
            🔑 Accesos
          </button>
        )}

        {/* NUEVO: Listado QR — exclusivo para ROOT, para no gastar lecturas de más */}
        {isRoot && (
          <button className={`tab ${tab === "listadoQR" ? "active" : ""}`} onClick={() => setTab("listadoQR")}>
            📋 Listado QR
          </button>
        )}

        {!isCobrador && <button className={`tab ${tab === "socios" ? "active" : ""}`} onClick={() => {
          setMapMemberDni(undefined);
          setTab("socios");
        }}>
          👥 Socios
        </button>}

        {canSeeMap && (
          <button className={`tab ${tab === "mapa" ? "active" : ""}`} onClick={() => setTab("mapa")}>
            📍 Mapa de socios
          </button>
        )}

        {canSeeCobros && (
          <button className={`tab ${tab === "cobros" ? "active" : ""}`} onClick={() => setTab("cobros")}>
            🧾 Cuotas y Servicios
          </button>
        )}
        </nav>

        <div className="app-actions">
          {themeButton}
          <span className="badge app-account" title={user.email ?? undefined}>{user.email}</span>
          <button className="button ghost" onClick={logout}>Salir</button>
        </div>
      </div>

      <div style={{ padding: 16 }}>
        {tab === "caja" && canSeeCaja && <Caja />}
        {tab === "cobros" && canSeeCobros && cobrosCenter && (
          <Cobros centerId={cobrosCenter} canWrite={canOperateCobros}
            onChangeCenter={setSelectedCenter} onOpenRendicion={openCuotasRendicion} />
        )}
        {tab === "cocina" && canSeeCocina && <Cocina />}
        {tab === "super" && canSeeSuper && <Supervisor />}
        {tab === "gabinete" && canSeeGabinete && <Gabinete />}
        {tab === "admin" && canSeeAdminViandas && <AdminViandasPage />}
        {tab === "rendicion" && (canSeeComedorRendicion || canSeeCobros) && (
          <div className="cobros-page">
            <nav className="cobros-view-tabs" aria-label="Tipos de rendición">
              {canSeeComedorRendicion && <button type="button" className={showCuotasRendicion ? "" : "active"}
                aria-pressed={!showCuotasRendicion} onClick={() => setRendicionType("comedor")}>Comedor</button>}
              {canSeeCobros && <button type="button" className={showCuotasRendicion ? "active" : ""}
                aria-pressed={showCuotasRendicion} onClick={() => setRendicionType("cuotas")}>Cuotas y Servicios</button>}
            </nav>
            {!showCuotasRendicion && canSeeComedorRendicion && <RendicionPage />}
            {showCuotasRendicion && canSeeCobros && cobrosCenter && (
              <CobrosRendicion centerId={cobrosCenter} canClose={canOperateCobros} onChangeCenter={setSelectedCenter} />
            )}
          </div>
        )}
        {tab === "adminRoles" && isRoot && <AdminRolesPage />}
        {tab === "auditoria" && (isRoot || isAdmin || isVisor) && <AuditoriaRendicionPage />}
        {tab === "listadoQR" && isRoot && <ListadoQRPage />}
        {tab === "socios" && !isCobrador && (
          <SociosPage key={mapMemberDni ?? "socios"} initialDni={mapMemberDni} canReadLocation={canSeeMap} />
        )}
        {tab === "mapa" && canSeeMap && (
          <Suspense fallback={<p>Cargando mapa…</p>}>
            <MapaSocios onOpenProfile={(dni) => { setMapMemberDni(dni); setTab("socios"); }} />
          </Suspense>
        )}
      </div>
    </div>
  );
}
