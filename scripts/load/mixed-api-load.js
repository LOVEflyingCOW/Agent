import http from "k6/http";
import { check } from "k6";
import { Counter, Rate, Trend } from "k6/metrics";

const mode = __ENV.MODE || "open";
const duration = __ENV.DURATION || "10s";
const closedVus = Math.max(1, Number(__ENV.VUS) || 1);
const maxVus = Math.max(
  closedVus,
  Number(__ENV.MAX_VUS) || Math.max(closedVus * 2, 1_000),
);
const arrivalRate = Math.max(1, Number(__ENV.RATE) || 1);
const timeout = __ENV.TIMEOUT || "20s";

export const options =
  mode === "closed"
    ? {
        scenarios: {
          mixed: {
            executor: "constant-vus",
            vus: closedVus,
            duration,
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
        scenarios: {
          mixed: {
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
      };

const status2xx = new Counter("stress_status_2xx");
const status3xx = new Counter("stress_status_3xx");
const status4xx = new Counter("stress_status_4xx");
const status5xx = new Counter("stress_status_5xx");
const networkErrors = new Counter("stress_network_errors");
const successRate = new Rate("stress_success_rate");
const operationCounters = {
  tree: new Counter("mixed_tree_requests"),
  file: new Counter("mixed_file_requests"),
  search: new Counter("mixed_search_requests"),
  quota: new Counter("mixed_quota_requests"),
};
const operationDurations = {
  tree: new Trend("mixed_tree_duration", true),
  file: new Trend("mixed_file_duration", true),
  search: new Trend("mixed_search_duration", true),
  quota: new Trend("mixed_quota_duration", true),
};

const headers = {
  Accept: "application/json",
  Cookie: __ENV.COOKIE || "",
  "x-csrf-token": __ENV.CSRF || "",
  "x-workspace-id": __ENV.WORKSPACE_ID || "",
};

const operations = parseWeights(__ENV.MIX || "tree:45,file:30,search:20,quota:5");
const paths = {
  representativePath: __ENV.REPRESENTATIVE_PATH || "README.md",
  searchQuery: __ENV.SEARCH_QUERY || "TANDEM_SCALE",
};
const totalWeight = operations.reduce((sum, operation) => sum + operation.weight, 0);

export default function () {
  const operation = chooseOperation(Math.random() * totalWeight);
  const response = execute(operation);
  const expected = expectedResponse(operation);
  const succeeded = response.status === 200 && bodyMatches(response, expected);

  operationCounters[operation].add(1);
  operationDurations[operation].add(response.timings.duration);
  successRate.add(succeeded);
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

  check(response, {
    [`${operation} returned the expected payload`]: () => succeeded,
  });
}

function execute(operation) {
  const url =
    operation === "tree"
      ? `${__ENV.BASE_URL}/api/repository/tree`
      : operation === "file"
        ? `${__ENV.BASE_URL}/api/repository/file?path=${paths.representativePath}`
        : operation === "search"
          ? `${__ENV.BASE_URL}/api/repository/search?q=${paths.searchQuery}&limit=20`
          : `${__ENV.BASE_URL}/api/repository/quota`;
  return http.get(url, {
    headers,
    timeout,
    tags: { operation },
  });
}

function expectedResponse(operation) {
  if (operation === "tree") return '"files"';
  if (operation === "file") return '"content"';
  if (operation === "search") return '"results"';
  return '"fileCount"';
}

function bodyMatches(response, marker) {
  return typeof response.body === "string" && response.body.includes(marker);
}

function chooseOperation(value) {
  let cursor = 0;
  for (const operation of operations) {
    cursor += operation.weight;
    if (value < cursor) return operation.name;
  }
  return operations.at(-1)?.name || "tree";
}

function parseWeights(value) {
  const parsed = String(value)
    .split(",")
    .map((entry) => {
      const [name, rawWeight] = entry.split(":", 2);
      const weight = Number(rawWeight);
      if (
        !["tree", "file", "search", "quota"].includes(name) ||
        !Number.isFinite(weight) ||
        weight <= 0
      ) {
        throw new Error(`Invalid mixed workload entry: ${entry}`);
      }
      return { name, weight };
    });
  const seen = new Set(parsed.map((operation) => operation.name));
  if (seen.size !== 4) {
    throw new Error("The mixed workload must include tree, file, search, and quota.");
  }
  return parsed;
}
