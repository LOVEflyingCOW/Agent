import http from "k6/http";
import { check } from "k6";
import { Counter, Rate, Trend } from "k6/metrics";

const mode = __ENV.MODE || "closed";
const duration = __ENV.DURATION || "10s";
const closedVus = Math.max(1, Number(__ENV.VUS) || 1);
const maxVus = Math.max(
  closedVus,
  Number(__ENV.MAX_VUS) || Math.max(closedVus * 2, 1_000),
);
const arrivalRate = Math.max(1, Number(__ENV.RATE) || 1);

export const options =
  mode === "open"
    ? {
        discardResponseBodies: true,
        scenarios: {
          arrival: {
            executor: "constant-arrival-rate",
            rate: arrivalRate,
            timeUnit: "1s",
            duration,
            preAllocatedVUs: closedVus,
            maxVUs: maxVus,
            gracefulStop: "10s",
          },
        },
        summaryTrendStats: [
          "avg",
          "min",
          "med",
          "p(90)",
          "p(95)",
          "p(99)",
          "max",
        ],
      }
    : {
        discardResponseBodies: true,
        vus: closedVus,
        duration,
        summaryTrendStats: [
          "avg",
          "min",
          "med",
          "p(90)",
          "p(95)",
          "p(99)",
          "max",
        ],
      };

const status2xx = new Counter("stress_status_2xx");
const status3xx = new Counter("stress_status_3xx");
const status4xx = new Counter("stress_status_4xx");
const status5xx = new Counter("stress_status_5xx");
const networkErrors = new Counter("stress_network_errors");
const successRate = new Rate("stress_success_rate");
const requestDuration = new Trend("stress_request_duration", true);
const statusCounters = {
  200: new Counter("stress_status_200"),
  201: new Counter("stress_status_201"),
  204: new Counter("stress_status_204"),
  400: new Counter("stress_status_400"),
  401: new Counter("stress_status_401"),
  403: new Counter("stress_status_403"),
  404: new Counter("stress_status_404"),
  409: new Counter("stress_status_409"),
  429: new Counter("stress_status_429"),
  500: new Counter("stress_status_500"),
  503: new Counter("stress_status_503"),
};

const headers = {
  Accept: "application/json",
  ...(__ENV.COOKIE ? { Cookie: __ENV.COOKIE } : {}),
  ...(__ENV.CSRF ? { "x-csrf-token": __ENV.CSRF } : {}),
  ...(__ENV.WORKSPACE_ID
    ? { "x-workspace-id": __ENV.WORKSPACE_ID }
    : {}),
};

export default function () {
  const response = http.get(
    `${__ENV.BASE_URL}${__ENV.PATH || "/api/health/live"}`,
    {
      headers,
      timeout: __ENV.TIMEOUT || "15s",
      tags: { endpoint: __ENV.ENDPOINT || "unknown" },
    },
  );

  if (response.status >= 200 && response.status < 300) {
    status2xx.add(1);
  } else if (response.status >= 300 && response.status < 400) {
    status3xx.add(1);
  } else if (response.status >= 400 && response.status < 500) {
    status4xx.add(1);
  } else if (response.status >= 500 && response.status < 600) {
    status5xx.add(1);
  }
  if (response.status === 0 || response.error_code) {
    networkErrors.add(1);
  }
  if (statusCounters[response.status]) {
    statusCounters[response.status].add(1);
  }

  const succeeded = response.status >= 200 && response.status < 300;
  successRate.add(succeeded);
  requestDuration.add(response.timings.duration);
  check(response, {
    "expected 2xx response": () => succeeded,
  });
}
