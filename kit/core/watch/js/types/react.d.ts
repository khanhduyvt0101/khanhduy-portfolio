import { Component, type ErrorInfo, type ReactNode } from "react";
import { type BrowserWatch } from "./browser/index.js";
import type { Scope } from "./core/client.js";
type Fallback = ReactNode | ((p: {
    error: unknown;
    resetError: () => void;
    eventId?: string;
}) => ReactNode);
export type ErrorBoundaryProps = {
    children?: ReactNode;
    fallback?: Fallback;
    onError?: (error: unknown, componentStack: string | undefined, eventId: string | undefined) => void;
    beforeCapture?: (scope: Scope, error: unknown, componentStack: string | undefined) => void;
    onReset?: () => void;
    watch?: BrowserWatch;
};
type State = {
    error: unknown;
    eventId?: string;
    has: boolean;
};
export declare class ErrorBoundary extends Component<ErrorBoundaryProps, State> {
    state: State;
    static getDerivedStateFromError(error: unknown): Partial<State>;
    componentDidCatch(error: unknown, info: ErrorInfo): void;
    resetError: () => void;
    render(): ReactNode;
}
export declare function withErrorBoundary<P extends object>(C: (p: P) => ReactNode, opts?: Omit<ErrorBoundaryProps, "children">): (p: P) => import("react").CElement<ErrorBoundaryProps, ErrorBoundary>;
export declare function captureRouterError(error: unknown, info?: {
    request?: Request;
    location?: {
        pathname?: string;
    };
}, w?: BrowserWatch): string | undefined;
/** in a route ErrorBoundary: useRouteErrorCapture(useRouteError()) */
export declare function useRouteErrorCapture(error: unknown): void;
export {};
