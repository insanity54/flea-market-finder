declare module "zipcodes" {
  export type ZipRecord = {
    zip: string;
    latitude: number;
    longitude: number;
    city: string;
    state: string;
    country: string;
  };
  const zipcodes: {
    lookup(zip: string | number): ZipRecord | undefined;
    lookupByCoords(lat: number, lon: number): ZipRecord | undefined;
    distance(zipA: string | number, zipB: string | number): number;
    radius(zip: string | number, miles: number): string[];
    states(): string[];
  };
  export default zipcodes;
}
