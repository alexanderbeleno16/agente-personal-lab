/**
 * Indicadores reales de la cabecera:
 * - SSE: estado de la conexión /events.
 * - Agente: ready del runner y generación en curso.
 * llama-server no se consulta porque no existe endpoint que exponga su salud;
 * por eso no se muestra ningún indicador que lo afirme.
 */

const CONNECTION_LABELS = {
  idle: 'Sin conexión',
  connecting: 'Conectando',
  open: 'Conectado',
  reconnecting: 'Reconectando',
  unauthorized: 'Sesión caducada',
  closed: 'Sin conexión',
  error: 'Sin conexión',
};

const CONNECTION_STATES = {
  idle: 'offline',
  connecting: 'connecting',
  open: 'ok',
  reconnecting: 'reconnecting',
  unauthorized: 'error',
  closed: 'offline',
  error: 'offline',
};

export function createHeader({ connectionChip, connectionLabel, agentChip, agentLabel, title }) {
  function setConnection(status) {
    if (!connectionChip) return;
    connectionChip.dataset.state = CONNECTION_STATES[status] ?? 'offline';
    if (connectionLabel) connectionLabel.textContent = CONNECTION_LABELS[status] ?? 'Sin conexión';
    connectionChip.setAttribute('title', 'Estado de la conexión SSE con el servidor');
  }

  function setAgent(state) {
    if (!agentChip) return;
    let label = 'Iniciando';
    let status = 'connecting';
    if (state.inactive) {
      label = 'Inactivo';
      status = 'error';
    } else if (state.busy) {
      label = 'Generando';
      status = 'busy';
    } else if (state.ready) {
      label = 'Listo';
      status = 'ok';
    } else if (state.readyKnown) {
      label = 'No disponible';
      status = 'error';
    }
    agentChip.dataset.state = status;
    if (agentLabel) agentLabel.textContent = label;
    agentChip.setAttribute('title', 'Disponibilidad del agente según sus eventos de estado');
  }

  return {
    setConnection,
    setAgent,
    setTitle(value) {
      if (title) title.textContent = value;
    },
  };
}
