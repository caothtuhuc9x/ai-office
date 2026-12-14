import { expect, it } from 'vitest';
import { envatoResults } from '../src/main/envato.js';

it('keeps only official item URLs from the Envato search response', () => {
  const result = envatoResults({ content: [{ type: 'text', text: JSON.stringify({ items: [
    { title: 'Weather station', item_url: 'https://elements.envato.com/weather-station-123' },
    { title: 'Other', item_url: 'https://elements.envato.com.example.net/preview' },
    { title: 'Alternate credentials', item_url: 'https://bad:pass@elements.envato.com/path' },
  ] }) }] });
  expect(result).toEqual([{ title: 'Weather station', url: 'https://elements.envato.com/weather-station-123' }]);
});
