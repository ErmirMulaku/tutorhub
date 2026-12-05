import { type ComponentFixture, TestBed } from '@angular/core/testing';
import { By } from '@angular/platform-browser';
import { provideRouter } from '@angular/router';
import { MockStore, provideMockStore } from '@ngrx/store/testing';
import { AuthApiService } from '../../core/auth/auth-api.service';
import { UiActions, uiFeature } from '../../core/ui/ui.store';
import { Icon } from '../../shared/icon';
import { LoginPage } from './login-page';

describe('LoginPage theme toggle', () => {
  let fixture: ComponentFixture<LoginPage>;
  let store: MockStore;
  const el = (): HTMLElement => fixture.nativeElement as HTMLElement;

  async function create(theme: 'light' | 'dark' = 'light'): Promise<void> {
    TestBed.configureTestingModule({
      imports: [LoginPage],
      providers: [
        provideRouter([]),
        provideMockStore(),
        { provide: AuthApiService, useValue: {} },
      ],
    });
    store = TestBed.inject<MockStore<object>>(MockStore);
    store.overrideSelector(uiFeature.selectTheme, theme);
    spyOn(store, 'dispatch');
    fixture = TestBed.createComponent(LoginPage);
    fixture.detectChanges(); // initial render + set signal inputs
    store.refreshState(); // push overridden selector value
    await fixture.whenStable(); // wait for CD to settle
  }

  // overrideSelector patches the shared selector itself — undo it, or it leaks into later specs.
  afterEach(() => store.resetSelectors());

  it('renders a theme toggle button', async () => {
    await create();
    expect(el().querySelector('button[aria-label="Toggle theme"]')).not.toBeNull();
  });

  it('dispatches toggleTheme when clicked', async () => {
    await create();
    const btn = el().querySelector<HTMLButtonElement>('button[aria-label="Toggle theme"]')!;
    btn.click();
    await fixture.whenStable();
    expect(store.dispatch).toHaveBeenCalledWith(UiActions.toggleTheme());
  });

  it('shows sun icon when theme is dark', async () => {
    await create('dark');
    const icon = fixture.debugElement.query(By.directive(Icon));
    expect(icon).not.toBeNull();
    expect((icon.componentInstance as Icon).name()).toBe('sun');
  });

  it('shows moon icon when theme is light', async () => {
    await create('light');
    const icon = fixture.debugElement.query(By.directive(Icon));
    expect(icon).not.toBeNull();
    expect((icon.componentInstance as Icon).name()).toBe('moon');
  });
});
