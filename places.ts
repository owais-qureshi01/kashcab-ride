// Demo coordinates (approximate). In production, resolve places and distances with a maps provider on the server.
export const PLACES: Record<string, [number, number]> = {
  "Lal Chowk": [34.0716, 74.8094], "Srinagar Airport": [33.9871, 74.7742], "Dal Gate": [34.09, 74.826],
  "University of Kashmir": [34.1288, 74.8383], "Gulmarg": [34.0484, 74.3805], "Pahalgam": [34.0161, 75.315],
  "Sonamarg": [34.303, 75.293], "Rajbagh": [34.065, 74.822], "Jawahar Nagar": [34.0725, 74.8185],
  "Rambagh": [34.075, 74.802], "Karan Nagar": [34.082, 74.807], "Khanyar": [34.098, 74.8], "Batamaloo": [34.063, 74.791],
  "Bemina": [34.06, 74.775], "Hyderpora": [34.047, 74.805], "Pantha Chowk": [34.025, 74.888], "Parimpora": [34.125, 74.785],
  "Soura (SKIMS)": [34.118, 74.804], "Nishat": [34.1089, 74.8728], "Shalimar": [34.1496, 74.8689], "Budgam": [34.019, 74.717],
  "Humhama": [34.015, 74.774], "Magam": [34.08, 74.63], "Beerwah": [34.012, 74.571], "Chadoora": [33.964, 74.769],
  "Khag": [33.9, 74.67], "Charar-i-Sharif": [33.839, 74.763],
};

export function roadKm(a: string, b: string): number {
  const r = Math.PI / 180, [la1, lo1] = PLACES[a], [la2, lo2] = PLACES[b];
  const x = Math.sin(((la2 - la1) * r) / 2), y = Math.sin(((lo2 - lo1) * r) / 2);
  const h = x * x + Math.cos(la1 * r) * Math.cos(la2 * r) * y * y;
  return 2 * 6371 * Math.asin(Math.sqrt(h)) * 1.4; // straight line x 1.4 as a rough road factor
}
