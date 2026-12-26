/** Pantalla de bienvenida: sugerencias reales que rellenan el compositor. */

export const SUGGESTIONS = Object.freeze([
  { category: 'Programación', icon: 'code', prompt: 'Ayúdame a depurar un error en mi código. Te pegaré el mensaje y el fragmento relevante.' },
  { category: 'Investigación', icon: 'search', prompt: 'Hazme un resumen estructurado de este tema y señala qué conviene verificar:' },
  { category: 'Productividad', icon: 'list', prompt: 'Ayúdame a organizar mi día en tres prioridades y un plan realista.' },
  { category: 'Aprendizaje', icon: 'book', prompt: 'Explícame este concepto con un ejemplo sencillo y después con más detalle:' },
  { category: 'Documentos', icon: 'document', prompt: 'Ayúdame a redactar un texto claro y profesional sobre el siguiente asunto:' },
  { category: 'Ideas', icon: 'lightbulb', prompt: 'Propón cinco ideas originales y prácticas para:' },
]);

export function createWelcome({ greeting, list, onSelect }) {
  const buttons = SUGGESTIONS.map((suggestion) => {
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'suggestion';
    button.dataset.prompt = suggestion.prompt;

    const label = document.createElement('span');
    label.className = 'suggestion-label';
    label.textContent = suggestion.category;

    const text = document.createElement('span');
    text.className = 'suggestion-text';
    text.textContent = suggestion.prompt;

    button.append(label, text);
    button.addEventListener('click', () => onSelect(suggestion.prompt));
    return button;
  });

  list.replaceChildren(...buttons);

  return {
    setUser(user) {
      const name = String(user?.displayName ?? user?.username ?? '').trim();
      greeting.textContent = name ? `Hola, ${name}` : 'Hola';
    },
  };
}
